/**
 * L1 learner memory storage backend.
 *
 * Every L1 profile and event read/write goes through {@link L1Backend}.
 * Production mounts a {@link PgL1Backend} per tenant via
 * {@link setL1BackendResolver} in server.ts; unit tests use
 * {@link FileL1Backend} over a temporary directory.
 */

import { join, resolve } from "node:path";
import { appendJsonl, readJson, readJsonl, readJsonlTail, writeJson } from "../../storage/file-store.js";
import { applyLearningEventToProfile } from "./auto-profile.js";
import { createDefaultProfile, type LearnerProfile, type LearningEvent } from "./types.js";

const PROFILE_FILE = "profile.json";
const EVENTS_FILE = "events.jsonl";

/** events.jsonl is rolled to a timestamped archive once it exceeds this size (FileL1Backend only). */
const EVENTS_MAX_BYTES = 10 * 1024 * 1024;
const EVENTS_TAIL_BYTES = 256 * 1024;

export interface IdempotentLearningEventResult<T> {
	profile: LearnerProfile;
	event: LearningEvent;
	value?: T;
	duplicate: boolean;
}

export interface IdempotentProfileResult {
	profile: LearnerProfile;
	duplicate: boolean;
}

export interface L1Backend {
	loadProfile(): Promise<LearnerProfile>;
	saveProfile(profile: LearnerProfile): Promise<void>;
	mutateProfile<R>(
		mutate: (profile: LearnerProfile) => { save: boolean; result: R } | Promise<{ save: boolean; result: R }>,
	): Promise<R>;
	recordEvent(event: LearningEvent): Promise<boolean>;
	loadEvents(): Promise<LearningEvent[]>;
	loadRecentEvents(count: number, tailBytes?: number): Promise<LearningEvent[]>;
	recordEventAndUpdateProfile(event: LearningEvent): Promise<LearnerProfile>;
	recordEventAndApplyProfileOnce<T>(
		event: LearningEvent,
		apply: (
			profile: LearnerProfile,
			persistedEvent: LearningEvent,
			allEvents: LearningEvent[],
		) => T | Promise<T>,
	): Promise<IdempotentLearningEventResult<T>>;
	applyProfileOperationOnce(
		operationId: string,
		apply: (profile: LearnerProfile) => void | Promise<void>,
	): Promise<IdempotentProfileResult>;
}

/** A call target: an L1 data dir (resolved through the registry) or a backend. */
export type L1Target = string | L1Backend;

type L1BackendResolver = (resolvedDir: string) => L1Backend | null;

let resolver: L1BackendResolver | null = null;
const backends = new Map<string, L1Backend>();

/**
 * Install the process-wide L1 backend resolver. The server registers one that
 * maps `<VIRTUAL_TENANT_ROOT>/tenants/<tenantId>/learner` to the tenant's
 * PgL1Backend. Unit tests leave this unset and use FileL1Backend.
 */
export function setL1BackendResolver(fn: L1BackendResolver | null): void {
	resolver = fn;
	backends.clear();
}

export function l1BackendFor(learnerDataDir: string): L1Backend {
	const key = resolve(learnerDataDir);
	if (resolver) {
		const resolved = resolver(key);
		if (!resolved) {
			throw new Error(`L1 backend resolver could not map tenant path: ${key}`);
		}
		return resolved;
	}
	let backend = backends.get(key);
	if (backend) return backend;
	backend = new FileL1Backend(key);
	backends.set(key, backend);
	return backend;
}

export function resolveL1Backend(target: L1Target): L1Backend {
	return typeof target === "string" ? l1BackendFor(target) : target;
}

/**
 * File-backed {@link L1Backend} over `profile.json` + `events.jsonl`.
 * Unit-test fake only; production always mounts {@link PgL1Backend}.
 */
export class FileL1Backend implements L1Backend {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly dataDir: string) {}

	private serialize<T>(fn: () => Promise<T> | T): Promise<T> {
		const next = this.chain.catch(() => undefined).then(() => fn());
		this.chain = next;
		return next;
	}

	private readProfileSync(): LearnerProfile {
		return readJson<LearnerProfile>(join(this.dataDir, PROFILE_FILE), createDefaultProfile());
	}

	private writeProfileSync(profile: LearnerProfile): void {
		profile.version += 1;
		profile.updated_at = new Date().toISOString();
		writeJson(join(this.dataDir, PROFILE_FILE), profile);
	}

	private readEventsSync(): LearningEvent[] {
		return readJsonl<LearningEvent>(join(this.dataDir, EVENTS_FILE));
	}

	private appendEventSync(event: LearningEvent): boolean {
		if (event.dedupe_key) {
			const existing = this.readEventsSync();
			if (existing.some((item) => item.dedupe_key === event.dedupe_key)) return false;
		}
		appendJsonl(join(this.dataDir, EVENTS_FILE), event, { maxBytes: EVENTS_MAX_BYTES });
		return true;
	}

	loadProfile(): Promise<LearnerProfile> {
		return this.serialize(() => this.readProfileSync());
	}

	saveProfile(profile: LearnerProfile): Promise<void> {
		return this.serialize(() => {
			this.writeProfileSync(profile);
		});
	}

	mutateProfile<R>(
		mutate: (profile: LearnerProfile) => { save: boolean; result: R } | Promise<{ save: boolean; result: R }>,
	): Promise<R> {
		return this.serialize(async () => {
			const profile = this.readProfileSync();
			const { save, result } = await mutate(profile);
			if (save) this.writeProfileSync(profile);
			return result;
		});
	}

	recordEvent(event: LearningEvent): Promise<boolean> {
		return this.serialize(() => this.appendEventSync(event));
	}

	loadEvents(): Promise<LearningEvent[]> {
		return this.serialize(() => this.readEventsSync());
	}

	loadRecentEvents(count: number, tailBytes: number = EVENTS_TAIL_BYTES): Promise<LearningEvent[]> {
		return this.serialize(() => {
			if (count <= 0) return [];
			return readJsonlTail<LearningEvent>(join(this.dataDir, EVENTS_FILE), tailBytes).slice(-count);
		});
	}

	recordEventAndUpdateProfile(event: LearningEvent): Promise<LearnerProfile> {
		return this.serialize(() => {
			const recorded = this.appendEventSync(event);
			const profile = this.readProfileSync();
			if (!recorded) return profile;
			if (applyLearningEventToProfile(profile, event)) {
				this.writeProfileSync(profile);
			}
			return profile;
		});
	}

	recordEventAndApplyProfileOnce<T>(
		event: LearningEvent,
		apply: (
			profile: LearnerProfile,
			persistedEvent: LearningEvent,
			allEvents: LearningEvent[],
		) => T | Promise<T>,
	): Promise<IdempotentLearningEventResult<T>> {
		return this.serialize(async () => {
			const operationId = event.dedupe_key?.trim();
			if (!operationId) throw new Error("An idempotent learning event requires a dedupe_key");
			const eventsBefore = this.readEventsSync();
			const existing = eventsBefore.find((item) => item.dedupe_key === operationId);
			const persistedEvent = existing ?? event;
			const current = this.readProfileSync();
			if (current.applied_operation_ids?.includes(operationId)) {
				return { profile: current, event: persistedEvent, duplicate: true };
			}
			if (!existing) this.appendEventSync(event);
			const allEvents = existing ? eventsBefore : [...eventsBefore, event];
			const profile = this.readProfileSync();
			const value = await apply(profile, persistedEvent, allEvents);
			profile.applied_operation_ids = [...(profile.applied_operation_ids ?? []), operationId];
			this.writeProfileSync(profile);
			return { profile, event: persistedEvent, value, duplicate: false };
		});
	}

	applyProfileOperationOnce(
		operationId: string,
		apply: (profile: LearnerProfile) => void | Promise<void>,
	): Promise<IdempotentProfileResult> {
		return this.serialize(async () => {
			const id = operationId.trim();
			if (!id) throw new Error("An idempotent profile mutation requires an operation ID");
			const profile = this.readProfileSync();
			if (profile.applied_operation_ids?.includes(id)) return { profile, duplicate: true };
			await apply(profile);
			profile.applied_operation_ids = [...(profile.applied_operation_ids ?? []), id];
			this.writeProfileSync(profile);
			return { profile, duplicate: false };
		});
	}
}
