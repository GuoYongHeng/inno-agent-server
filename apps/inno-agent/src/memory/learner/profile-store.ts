import {
	resolveL1Backend,
	type IdempotentLearningEventResult,
	type IdempotentProfileResult,
	type L1Target,
} from "./l1-backend.js";
import type { LearnerProfile, LearningEvent } from "./types.js";

export type { IdempotentLearningEventResult, IdempotentProfileResult, L1Target };

/**
 * Load the learner profile. Returns a default empty profile if not found.
 */
export function loadProfile(target: L1Target): Promise<LearnerProfile> {
	return resolveL1Backend(target).loadProfile();
}

/**
 * Save the learner profile (increments version, updates timestamp).
 */
export function saveProfile(target: L1Target, profile: LearnerProfile): Promise<void> {
	return resolveL1Backend(target).saveProfile(profile);
}

/**
 * Atomically read, mutate, and optionally persist the learner profile.
 * Under PgL1Backend this holds a row-level lock across the read-modify-write.
 */
export function mutateProfile<R>(
	target: L1Target,
	mutate: (profile: LearnerProfile) => { save: boolean; result: R } | Promise<{ save: boolean; result: R }>,
): Promise<R> {
	return resolveL1Backend(target).mutateProfile(mutate);
}

/**
 * Record a learning event, deduplicating by `dedupe_key` when set.
 */
export function recordEvent(target: L1Target, event: LearningEvent): Promise<boolean> {
	return resolveL1Backend(target).recordEvent(event);
}

/**
 * Record a learning event and immediately fold deterministic signals into the
 * learner profile.
 */
export function recordEventAndUpdateProfile(target: L1Target, event: LearningEvent): Promise<LearnerProfile> {
	return resolveL1Backend(target).recordEventAndUpdateProfile(event);
}

/**
 * Apply a durable event and every derived profile mutation exactly once per
 * operation ID.
 */
export function recordEventAndApplyProfileOnce<T>(
	target: L1Target,
	event: LearningEvent,
	apply: (
		profile: LearnerProfile,
		persistedEvent: LearningEvent,
		allEvents: LearningEvent[],
	) => T | Promise<T>,
): Promise<IdempotentLearningEventResult<T>> {
	return resolveL1Backend(target).recordEventAndApplyProfileOnce(event, apply);
}

/**
 * Apply a direct profile mutation and its replay marker in one atomic write.
 */
export function applyProfileOperationOnce(
	target: L1Target,
	operationId: string,
	apply: (profile: LearnerProfile) => void | Promise<void>,
): Promise<IdempotentProfileResult> {
	return resolveL1Backend(target).applyProfileOperationOnce(operationId, apply);
}

/**
 * Check whether the learner profile is effectively empty (new user).
 */
export function isProfileEmpty(profile: LearnerProfile): boolean {
	return profile.goals.length === 0
		&& profile.knowledge_states.length === 0
		&& profile.profile_summary === ""
		&& profile.preferences.explanation_style.length === 0
		&& profile.preferences.practice_style.length === 0;
}

/**
 * Load all recorded learning events in chronological order.
 */
export function loadEvents(target: L1Target): Promise<LearningEvent[]> {
	return resolveL1Backend(target).loadEvents();
}

/**
 * Load only the most recent learning events in chronological order.
 */
export function loadRecentEvents(target: L1Target, count: number, tailBytes?: number): Promise<LearningEvent[]> {
	return resolveL1Backend(target).loadRecentEvents(count, tailBytes);
}
