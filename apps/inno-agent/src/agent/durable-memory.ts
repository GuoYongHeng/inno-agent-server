import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createLearnerTools } from "../memory/learner/learner-tools.js";
import { buildContextPack, formatContextPackForPrompt } from "../memory/learner/context-pack.js";
import { isProfileEmpty, loadProfile, loadRecentEvents } from "../memory/learner/profile-store.js";
import { createL2Tools } from "../memory/l2/l2-tools.js";
import type { WorkspaceFileAccess } from "../workspace/workspace-files.js";
import { createL3Tools, type ScopedL3Memory } from "../memory/l3/l3-tools.js";
import { logger } from "../logger.js";
import { ONBOARDING_GUIDE } from "./system-prompt.js";

export interface DurableMemoryToolOptions {
	sessionId: string;
	learnerDataDir?: string;
	l2DataDir: string;
	workspaceDir: string;
	/** Workspace file access seam for l2_archive file parsing/materialization. */
	files?: WorkspaceFileAccess;
	l1Enabled?: boolean;
	l2Enabled: boolean;
	l3?: {
		memory: Pick<ScopedL3Memory, "recall">;
		enabled: boolean;
	};
}

const DURABLE_L1_TOOLS = new Set([
	"get_learner_context",
	"record_learning_event",
	"record_learning_evidence",
	"assess_learning_prerequisites",
	"review_learner_profile",
	"patch_learner_profile",
	"update_learner_profile",
]);

export async function buildDurableInstructions(
	baseInstructions: string,
	options: Pick<DurableMemoryToolOptions, "learnerDataDir" | "l1Enabled">,
): Promise<string> {
	if (!options.learnerDataDir || options.l1Enabled === false) return baseInstructions;
	const [profile, recentEvents] = await Promise.all([
		loadProfile(options.learnerDataDir),
		loadRecentEvents(options.learnerDataDir, 8),
	]);
	const sections = [baseInstructions];
	const empty = isProfileEmpty(profile);
	if (empty) sections.push(ONBOARDING_GUIDE);
	const context = buildContextPack(profile, recentEvents);
	sections.push(formatContextPackForPrompt(context));
	logger.debug({
		profileVersion: profile.version,
		empty,
		recentEvents: recentEvents.length,
		goals: profile.goals.length,
		concepts: profile.knowledge_states.length,
	}, "L1 learner context injected into durable instructions");
	return sections.join("\n\n");
}

/** Memory surface for durable sessions. L1 event/evidence/profile writes use the
 * stable durable tool-call identity and serialize via PG transactions; L2
 * archive resumes by content hash and manifest without nested model calls; L3
 * recall is read-only. */
export function createDurableMemoryTools(options: DurableMemoryToolOptions): ToolRegistration[] {
	const learnerTools = options.learnerDataDir
		? createLearnerTools(
			options.learnerDataDir,
			"default",
			() => options.l1Enabled !== false,
			options.l2DataDir,
			() => options.l2Enabled,
			(toolCallId) => `${options.sessionId}:${toolCallId}`,
		).filter((tool) => DURABLE_L1_TOOLS.has(tool.name))
		: [];
	const l2Tools = createL2Tools(
		options.l2DataDir,
		() => options.l2Enabled,
		undefined,
		() => options.workspaceDir,
		true,
		true,
		undefined,
		() => options.files,
	);
	const l3Tools = options.l3
		? createL3Tools(options.l3.memory, () => options.sessionId, () => options.l3!.enabled)
		: [];
	return [...learnerTools, ...l2Tools, ...l3Tools];
}

/** Return native registrations. Every memory tool is idempotent or read-only, so
 * all are replay-safe: L1 operations dedupe by durable operation ID; L2 archive
 * resumes by content hash and manifest. */
export function createDurableMemoryRegistrations(
	options: DurableMemoryToolOptions,
): ToolRegistration[] {
	return createDurableMemoryTools(options).map((tool) => ({ ...tool, replay: "safe" }));
}
