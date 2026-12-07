import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readAuthRuntimeConfig } from "../../auth/config.js";
import { migrateAuthDatabase } from "../../auth/migration.js";
import { startTemporaryPostgres, type TemporaryPostgres } from "../../db/test-postgres.js";
import { MemoryObjectStore } from "../../object-store/index.js";
import { TenantStore, type TenantContext } from "../../tenants/store.js";
import { PgL2Backend } from "../l2/pg-l2-backend.js";
import { serializeFrontmatter } from "../l2/wiki-maintainer.js";
import { applyLearningEventToProfile } from "./auto-profile.js";
import { createLearningEvidenceEvent } from "./evidence.js";
import { PgL1Backend } from "./pg-l1-backend.js";
import { loadPrerequisiteEdges } from "./prerequisite-store.js";
import { applyProfilePatch } from "./profile-updater.js";
import { createLearningEvent } from "./types.js";

let postgres: TemporaryPostgres;
let pool: Pool;
let tenantA: TenantContext;
let tenantB: TenantContext;
let objects: MemoryObjectStore;

beforeAll(async () => {
	postgres = await startTemporaryPostgres();
	await migrateAuthDatabase(readAuthRuntimeConfig({
		INNO_AUTH_MODE: "better-auth",
		DATABASE_URL: postgres.databaseUrl,
		BETTER_AUTH_SECRET: "l1-pg-integration-secret-at-least-32-characters",
		BETTER_AUTH_URL: "http://127.0.0.1",
	}));
	pool = new Pool({ connectionString: postgres.databaseUrl });
	const store = new TenantStore(pool);
	for (const id of ["l1-user-a", "l1-user-b"]) {
		await pool.query(
			`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $1, $2, false, NOW(), NOW())`,
			[id, `${id}@example.com`],
		);
	}
	tenantA = await store.ensurePersonalTenant("l1-user-a");
	tenantB = await store.ensurePersonalTenant("l1-user-b");
	objects = new MemoryObjectStore();
});

afterAll(async () => {
	await pool?.end();
	await postgres?.close();
});

describe("PgL1Backend", () => {
	it("persists profiles, isolates tenants, and serializes concurrent mutations", async () => {
		const backendA = new PgL1Backend(pool, tenantA.tenantId);
		const backendB = new PgL1Backend(pool, tenantB.tenantId);

		const initialA = await backendA.loadProfile();
		expect(initialA.version).toBe(0);
		expect(initialA.goals).toEqual([]);

		// Concurrent mutations on tenant A must both land without lost updates.
		await Promise.all([
			backendA.mutateProfile((profile) => {
				applyProfilePatch(profile, { profile_summary_append: "line 1" });
				return { save: true, result: undefined };
			}),
			backendA.mutateProfile((profile) => {
				applyProfilePatch(profile, { profile_summary_append: "line 2" });
				return { save: true, result: undefined };
			}),
		]);

		const afterA = await backendA.loadProfile();
		expect(afterA.version).toBe(2);
		expect(afterA.profile_summary).toContain("line 1");
		expect(afterA.profile_summary).toContain("line 2");

		// Tenant B remains completely isolated.
		const afterB = await backendB.loadProfile();
		expect(afterB.version).toBe(0);
		expect(afterB.profile_summary).toBe("");
	});

	it("records, deduplicates, and tail-reads learning events in chronological order", async () => {
		const backend = new PgL1Backend(pool, tenantB.tenantId);
		const ids: string[] = [];
		for (let i = 0; i < 5; i++) {
			const event = createLearningEvent("student", "concept_explained", {}, { seq: i });
			event.dedupe_key = `seq-${i}`;
			expect(await backend.recordEvent(event)).toBe(true);
			ids.push(event.event_id);
		}
		// Duplicate dedupe_key is ignored atomically by PG unique partial index.
		const dup = createLearningEvent("student", "concept_explained", {}, { seq: 0 });
		dup.dedupe_key = "seq-0";
		expect(await backend.recordEvent(dup)).toBe(false);

		const all = await backend.loadEvents();
		expect(all.map((e) => e.event_id)).toEqual(ids);

		const recent = await backend.loadRecentEvents(3);
		expect(recent.map((e) => e.event_id)).toEqual(ids.slice(-3));
	});

	it("applies durable event and profile mutations idempotently across retries", async () => {
		const backend = new PgL1Backend(pool, tenantA.tenantId);
		const event = createLearningEvidenceEvent("student", {
			concept_id: "rust.ownership",
			kind: "application",
			result: "correct",
			evaluator: "teacher",
			evaluator_confidence: 0.95,
			dedupe_key: "durable:sess-1:call-1",
		});

		const first = await backend.recordEventAndApplyProfileOnce(event, (profile, persisted, allEvents) => {
			applyLearningEventToProfile(profile, persisted);
			return allEvents.length;
		});
		const retry = await backend.recordEventAndApplyProfileOnce(event, (profile, persisted, allEvents) => {
			applyLearningEventToProfile(profile, persisted);
			return allEvents.length;
		});

		expect(first.duplicate).toBe(false);
		expect(first.value).toBeGreaterThanOrEqual(1);
		expect(retry.duplicate).toBe(true);
		expect(retry.profile.version).toBe(first.profile.version);
		expect(retry.event.event_id).toBe(event.event_id);

		const op1 = await backend.applyProfileOperationOnce("patch:sess-1:call-2", (profile) => {
			applyProfilePatch(profile, { concept_id: "rust.borrowing", concept_name: "Borrowing", mastery: 0.5 });
		});
		const op2 = await backend.applyProfileOperationOnce("patch:sess-1:call-2", (profile) => {
			applyProfilePatch(profile, { concept_id: "rust.borrowing", concept_name: "Borrowing", mastery: 0.9 });
		});
		expect(op1.duplicate).toBe(false);
		expect(op2.duplicate).toBe(true);
		expect(op2.profile.knowledge_states.find((k) => k.concept_id === "rust.borrowing")?.mastery).toBe(0.5);
	});

	it("loads L2 concept prerequisite edges from PgL2Backend without local disk", async () => {
		const l2 = new PgL2Backend(pool, tenantA.tenantId, objects);
		const frontmatter = serializeFrontmatter({
			title: "斜面加速度",
			created: "2026-12-07",
			updated: "2026-12-07",
			type: "concept",
			tags: ["physics"],
			sources: [],
			source_ids: [],
			status: "reviewed",
			confidence: "high",
			concept_id: "physics.inclined_plane",
			prerequisites: [{
				concept_id: "physics.force_decomposition",
				relation: "required",
				required_level: 0.7,
				importance: 0.9,
				source: "teacher",
				source_confidence: 1,
				rationale: "需要先掌握力的分解。",
			}],
		});
		await l2.writeText("wiki/concepts/inclined-plane.md", `${frontmatter}\n正文。\n`);

		const edges = await loadPrerequisiteEdges(l2, "physics.inclined_plane");
		expect(edges).toHaveLength(1);
		expect(edges[0]).toMatchObject({
			prerequisite_concept_id: "physics.force_decomposition",
			required_level: 0.7,
			source: "teacher",
		});
	});
});
