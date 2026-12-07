/**
 * PostgreSQL-backed L1 learner memory backend (`l1_profiles` + `l1_events`).
 *
 * Every read-modify-write runs inside a PostgreSQL transaction taking a
 * row-level `FOR UPDATE` lock on the tenant's `l1_profiles` row, so concurrent
 * tool calls and HTTP edits (even across multiple workers) serialize cleanly
 * without lost updates or duplicate durable replays.
 */

import type { Pool, PoolClient } from "pg";
import { logger } from "../../logger.js";
import { withTenantTransaction } from "../../tenants/schema.js";
import { applyLearningEventToProfile } from "./auto-profile.js";
import type { IdempotentLearningEventResult, IdempotentProfileResult, L1Backend } from "./l1-backend.js";
import { createDefaultProfile, type LearnerProfile, type LearningEvent } from "./types.js";

function withoutNul(value: unknown): unknown {
	if (typeof value === "string") return value.includes("\0") ? value.replaceAll("\0", "") : value;
	if (Array.isArray(value)) return value.map(withoutNul);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v !== undefined) out[k.replaceAll("\0", "")] = withoutNul(v);
		}
		return out;
	}
	return value;
}

function toJsonb(value: unknown): string {
	return JSON.stringify(withoutNul(value));
}

export class PgL1Backend implements L1Backend {
	constructor(
		private readonly pool: Pool,
		private readonly tenantId: string,
	) {}

	private async runTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
		const client = await this.pool.connect();
		try {
			return await withTenantTransaction(client, () => fn(client));
		} finally {
			client.release();
		}
	}

	/** Ensure the tenant's profile row exists and lock it for this transaction. */
	private async lockProfileRow(client: PoolClient): Promise<LearnerProfile> {
		const fallback = createDefaultProfile();
		const inserted = await client.query<{ tenant_id: string }>(
			`INSERT INTO l1_profiles (tenant_id, profile, version)
			 VALUES ($1, $2::jsonb, $3)
			 ON CONFLICT (tenant_id) DO NOTHING
			 RETURNING tenant_id`,
			[this.tenantId, toJsonb(fallback), fallback.version],
		);
		if (inserted.rowCount === 1) {
			logger.info({ tenantId: this.tenantId }, "L1 learner profile initialized in PostgreSQL");
		}
		const row = await client.query<{ profile: LearnerProfile }>(
			"SELECT profile FROM l1_profiles WHERE tenant_id = $1 FOR UPDATE",
			[this.tenantId],
		);
		return structuredClone(row.rows[0]?.profile ?? fallback);
	}

	private async persistProfileTx(client: PoolClient, profile: LearnerProfile): Promise<void> {
		profile.version += 1;
		profile.updated_at = new Date().toISOString();
		await client.query(
			`INSERT INTO l1_profiles (tenant_id, profile, version, updated_at)
			 VALUES ($1, $2::jsonb, $3, now())
			 ON CONFLICT (tenant_id) DO UPDATE
			 SET profile = EXCLUDED.profile,
			     version = EXCLUDED.version,
			     updated_at = now()`,
			[this.tenantId, toJsonb(profile), profile.version],
		);
	}

	private async insertEventTx(client: PoolClient, event: LearningEvent): Promise<boolean> {
		const dedupeKey = event.dedupe_key?.trim() || null;
		const res = await client.query<{ id: string }>(
			`INSERT INTO l1_events (tenant_id, event_id, dedupe_key, event)
			 VALUES ($1, $2, $3, $4::jsonb)
			 ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
			 RETURNING id`,
			[this.tenantId, event.event_id, dedupeKey, toJsonb(event)],
		);
		return res.rowCount === 1;
	}

	private async loadEventsTx(client: PoolClient): Promise<LearningEvent[]> {
		const res = await client.query<{ event: LearningEvent }>(
			"SELECT event FROM l1_events WHERE tenant_id = $1 ORDER BY id ASC",
			[this.tenantId],
		);
		return res.rows.map((row) => row.event);
	}

	async loadProfile(): Promise<LearnerProfile> {
		const res = await this.pool.query<{ profile: LearnerProfile }>(
			"SELECT profile FROM l1_profiles WHERE tenant_id = $1",
			[this.tenantId],
		);
		return res.rows[0]?.profile ? structuredClone(res.rows[0].profile) : createDefaultProfile();
	}

	async saveProfile(profile: LearnerProfile): Promise<void> {
		await this.runTx(async (client) => {
			await this.persistProfileTx(client, profile);
		});
	}

	async mutateProfile<R>(
		mutate: (profile: LearnerProfile) => { save: boolean; result: R } | Promise<{ save: boolean; result: R }>,
	): Promise<R> {
		return this.runTx(async (client) => {
			const profile = await this.lockProfileRow(client);
			const { save, result } = await mutate(profile);
			if (save) {
				await this.persistProfileTx(client, profile);
				logger.debug({ tenantId: this.tenantId, version: profile.version }, "L1 learner profile mutated");
			}
			return result;
		});
	}

	async recordEvent(event: LearningEvent): Promise<boolean> {
		return this.runTx((client) => this.insertEventTx(client, event));
	}

	async loadEvents(): Promise<LearningEvent[]> {
		const res = await this.pool.query<{ event: LearningEvent }>(
			"SELECT event FROM l1_events WHERE tenant_id = $1 ORDER BY id ASC",
			[this.tenantId],
		);
		return res.rows.map((row) => row.event);
	}

	async loadRecentEvents(count: number): Promise<LearningEvent[]> {
		if (count <= 0) return [];
		const res = await this.pool.query<{ event: LearningEvent }>(
			`SELECT event FROM (
				SELECT id, event FROM l1_events
				WHERE tenant_id = $1
				ORDER BY id DESC
				LIMIT $2
			) recent
			ORDER BY id ASC`,
			[this.tenantId, count],
		);
		return res.rows.map((row) => row.event);
	}

	async recordEventAndUpdateProfile(event: LearningEvent): Promise<LearnerProfile> {
		return this.runTx(async (client) => {
			const profile = await this.lockProfileRow(client);
			const recorded = await this.insertEventTx(client, event);
			if (!recorded) {
				logger.debug({ tenantId: this.tenantId, eventId: event.event_id, dedupeKey: event.dedupe_key }, "L1 learning event skipped as duplicate");
				return profile;
			}
			const updated = applyLearningEventToProfile(profile, event);
			if (updated) await this.persistProfileTx(client, profile);
			logger.debug({
				tenantId: this.tenantId,
				eventId: event.event_id,
				eventType: event.event_type,
				profileUpdated: updated,
				version: profile.version,
			}, "L1 learning event recorded");
			return profile;
		});
	}

	async recordEventAndApplyProfileOnce<T>(
		event: LearningEvent,
		apply: (
			profile: LearnerProfile,
			persistedEvent: LearningEvent,
			allEvents: LearningEvent[],
		) => T | Promise<T>,
	): Promise<IdempotentLearningEventResult<T>> {
		const operationId = event.dedupe_key?.trim();
		if (!operationId) throw new Error("An idempotent learning event requires a dedupe_key");
		return this.runTx(async (client) => {
			const profile = await this.lockProfileRow(client);
			const existingRow = await client.query<{ event: LearningEvent }>(
				"SELECT event FROM l1_events WHERE tenant_id = $1 AND dedupe_key = $2 LIMIT 1",
				[this.tenantId, operationId],
			);
			const existing = existingRow.rows[0]?.event;
			const persistedEvent = existing ?? event;
			if (profile.applied_operation_ids?.includes(operationId)) {
				logger.info({
					tenantId: this.tenantId,
					operationId,
					eventId: persistedEvent.event_id,
					version: profile.version,
				}, "L1 durable learning event replay deduplicated");
				return { profile, event: persistedEvent, duplicate: true };
			}
			if (!existing) await this.insertEventTx(client, event);
			const allEvents = await this.loadEventsTx(client);
			const value = await apply(profile, persistedEvent, allEvents);
			profile.applied_operation_ids = [...(profile.applied_operation_ids ?? []), operationId];
			await this.persistProfileTx(client, profile);
			logger.info({
				tenantId: this.tenantId,
				operationId,
				eventId: persistedEvent.event_id,
				eventType: persistedEvent.event_type,
				version: profile.version,
			}, "L1 learning event persisted and applied");
			return { profile, event: persistedEvent, value, duplicate: false };
		});
	}

	async applyProfileOperationOnce(
		operationId: string,
		apply: (profile: LearnerProfile) => void | Promise<void>,
	): Promise<IdempotentProfileResult> {
		const id = operationId.trim();
		if (!id) throw new Error("An idempotent profile mutation requires an operation ID");
		return this.runTx(async (client) => {
			const profile = await this.lockProfileRow(client);
			if (profile.applied_operation_ids?.includes(id)) {
				logger.info({
					tenantId: this.tenantId,
					operationId: id,
					version: profile.version,
				}, "L1 durable profile mutation replay deduplicated");
				return { profile, duplicate: true };
			}
			await apply(profile);
			profile.applied_operation_ids = [...(profile.applied_operation_ids ?? []), id];
			await this.persistProfileTx(client, profile);
			logger.info({
				tenantId: this.tenantId,
				operationId: id,
				version: profile.version,
			}, "L1 profile mutation persisted");
			return { profile, duplicate: false };
		});
	}
}
