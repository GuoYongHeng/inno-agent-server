import { applyLearningEventToProfile, learningEventSummarySentence } from "./auto-profile.js";
import { loadEvents, mutateProfile, type L1Target } from "./profile-store.js";

/**
 * Replays recorded events into the current profile. This is useful after
 * upgrading L1 rules so existing events start contributing to context.
 */
export async function rebuildProfileFromEvents(target: L1Target): Promise<number> {
	const events = await loadEvents(target);
	return mutateProfile(target, (profile) => {
		const before = JSON.stringify(profile);
		let applied = 0;

		for (const event of events) {
			if (applyLearningEventToProfile(profile, event, { updateSummary: false })) {
				applied += 1;
			}
		}

		const summary = events
			.map(learningEventSummarySentence)
			.filter((line): line is string => !!line)
			.slice(-8)
			.join("\n");
		if (profile.profile_summary !== summary) {
			profile.profile_summary = summary;
			applied += 1;
		}

		const changed = before !== JSON.stringify(profile);
		return { save: changed, result: changed ? applied : 0 };
	});
}
