import { logger } from "../../logger.js";
import { l2Store, type L2Target } from "../l2/l2-backend.js";
import type { ConfidenceLevel } from "../l2/types.js";
import { parseFrontmatter } from "../l2/wiki-maintainer.js";
import type { PrerequisiteEdge } from "./prerequisite-resolver.js";

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, value));
}

function confidenceFromPage(value: ConfidenceLevel): number {
	if (value === "high") return 0.9;
	if (value === "low") return 0.4;
	return 0.65;
}

export interface LoadPrerequisiteOptions {
	scope?: string;
}

/**
 * Read explicit prerequisite edges from L2 concept-page frontmatter via
 * {@link L2Backend} (PgL2Backend in production, FileL2Backend in unit tests).
 * Ordinary wikilinks are intentionally ignored because relatedness is not a
 * directional teaching dependency.
 */
export async function loadPrerequisiteEdges(
	l2Target: L2Target | undefined,
	targetConceptId: string,
	options: LoadPrerequisiteOptions = {},
): Promise<PrerequisiteEdge[]> {
	if (!l2Target || !targetConceptId.trim()) return [];
	const backend = l2Store(l2Target);
	const paths = (await backend.listPaths("wiki/concepts")).filter((path) => path.endsWith(".md"));
	const edges: PrerequisiteEdge[] = [];
	for (const path of paths) {
		const raw = await backend.readText(path);
		if (!raw) continue;
		const parsed = parseFrontmatter(raw);
		const frontmatter = parsed.frontmatter;
		if (!frontmatter || frontmatter.concept_id !== targetConceptId) continue;
		for (const item of frontmatter.prerequisites ?? []) {
			if (options.scope && item.scope && item.scope !== options.scope) continue;
			edges.push({
				target_concept_id: targetConceptId,
				prerequisite_concept_id: item.concept_id,
				relation: item.relation ?? "required",
				required_level: clamp01(item.required_level ?? 0.65),
				importance: clamp01(item.importance ?? 0.8),
				source: item.source ?? "imported",
				source_confidence: clamp01(item.source_confidence ?? confidenceFromPage(frontmatter.confidence)),
				rationale: item.rationale ?? `L2 概念页声明 ${item.concept_id} 为前置知识。`,
				scope: item.scope,
			});
		}
	}
	logger.debug({ targetConceptId, scannedPages: paths.length, edges: edges.length }, "L1 prerequisite edges loaded from L2");
	return edges;
}
