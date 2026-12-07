import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLearningEvidenceEvent } from "./evidence.js";
import { loadEvents, loadRecentEvents, recordEvent, recordEventAndApplyProfileOnce, recordEventAndUpdateProfile } from "./profile-store.js";
import { applyLearningEventToProfile } from "./auto-profile.js";
import { createLearningEvent, type LearningEvent } from "./types.js";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "inno-profile-store-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

async function recordEvents(count: number, payloadSize = 0): Promise<LearningEvent[]> {
	const events: LearningEvent[] = [];
	for (let i = 0; i < count; i++) {
		const event = createLearningEvent("learner", "concept_explained", {}, { n: i, pad: "x".repeat(payloadSize) });
		await recordEvent(dir, event);
		events.push(event);
	}
	return events;
}

describe("loadRecentEvents", () => {
	it("returns the last N events in order", async () => {
		const events = await recordEvents(5);
		const recent = await loadRecentEvents(dir, 3);
		expect(recent.map((e) => e.event_id)).toEqual(events.slice(-3).map((e) => e.event_id));
	});

	it("returns everything when fewer than N events exist", async () => {
		const events = await recordEvents(2);
		expect((await loadRecentEvents(dir, 8)).map((e) => e.event_id)).toEqual(events.map((e) => e.event_id));
	});

	it("returns [] when no events have been recorded", async () => {
		expect(await loadRecentEvents(dir, 8)).toEqual([]);
	});

	it("reads only the tail window and tolerates a partial first line", async () => {
		// Events padded so the file far exceeds the tail window: the window
		// starts mid-record, and that partial record must be dropped rather
		// than crash or corrupt the parse.
		const events = await recordEvents(10, 200);
		const singleLineSize = JSON.stringify(events[0]).length + 1;
		const recent = await loadRecentEvents(dir, 10, singleLineSize * 3);
		expect(recent.length).toBeGreaterThanOrEqual(2);
		expect(recent.length).toBeLessThan(10);
		expect(recent.map((e) => e.event_id)).toEqual(events.slice(-recent.length).map((e) => e.event_id));
	});

	it("loadEvents still replays the full log for rebuilds", async () => {
		const events = await recordEvents(10, 200);
		expect((await loadEvents(dir)).map((e) => e.event_id)).toEqual(events.map((e) => e.event_id));
	});
});

describe("learning evidence ledger", () => {
	it("deduplicates retry-safe evidence writes", async () => {
		const event = createLearningEvidenceEvent("student", {
			concept_id: "physics.force_decomposition",
			kind: "application",
			result: "correct",
			evaluator: "teacher",
			evaluator_confidence: 1,
			dedupe_key: "session-1:question-1:answer-1",
		});

		await recordEventAndUpdateProfile(dir, event);
		await recordEventAndUpdateProfile(dir, event);
		expect(await loadEvents(dir)).toHaveLength(1);
	});

	it("does not increase mastery merely because the assistant explained a concept", async () => {
		const event = createLearningEvent(
			"student",
			"concept_explained",
			{ concept_ids: ["physics.force_decomposition"] },
			{ topic: "力的分解" },
		);
		const profile = await recordEventAndUpdateProfile(dir, event);
		expect(profile.knowledge_states[0].mastery).toBe(0.05);
		expect(profile.knowledge_states[0].stability).toBe(0.1);
	});
});

describe("durable learning event recovery", () => {
	it("resumes the event/profile crash gap without applying the event twice", async () => {
		const event = createLearningEvent(
			"student",
			"concept_explained",
			{ concept_ids: ["physics.force_decomposition"] },
			{ topic: "力的分解" },
		);
		event.dedupe_key = "record_learning_event:durable-session:tool-call";
		// Simulate a process dying after the JSONL append but before the profile write.
		await recordEvent(dir, event);

		const recovered = await recordEventAndApplyProfileOnce(dir, event, (profile, persisted) => {
			applyLearningEventToProfile(profile, persisted);
		});
		const retry = await recordEventAndApplyProfileOnce(dir, {
			...createLearningEvent("student", "concept_explained", {}, {}),
			dedupe_key: event.dedupe_key,
		}, (profile, persisted) => {
			applyLearningEventToProfile(profile, persisted);
		});

		expect(recovered.duplicate).toBe(false);
		expect(retry.duplicate).toBe(true);
		expect(retry.event.event_id).toBe(event.event_id);
		expect(retry.profile).toEqual(recovered.profile);
		expect(await loadEvents(dir)).toHaveLength(1);
		expect(recovered.profile.applied_operation_ids).toEqual([event.dedupe_key]);
	});
});
