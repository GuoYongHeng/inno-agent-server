import { describe, expect, it } from "vitest";
import {
	resolveRegistryShardIdentity,
	WorkerTargetResolver,
	type WorkerMember,
} from "./worker-registry.js";
import { resolveDurableShardId } from "./durable-tenant-router.js";

const env = (overrides: Record<string, string>): NodeJS.ProcessEnv => ({ ...overrides });
const resolveId = (e: NodeJS.ProcessEnv) => resolveDurableShardId(e);

describe("resolveRegistryShardIdentity", () => {
	it("is off without the registry flag", () => {
		expect(resolveRegistryShardIdentity(env({}), 3000, resolveId)).toBeNull();
		expect(resolveRegistryShardIdentity(env({ INNO_DURABLE_SHARD_REGISTRY: "0" }), 3000, resolveId)).toBeNull();
	});

	it("resolves worker id from explicit shard id or HOSTNAME", () => {
		expect(resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_WORKER_ENDPOINT: "http://worker-a:3000",
		}), 3000, resolveId)?.workerId).toBe("worker-a");
		expect(resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "true",
			HOSTNAME: "inno-agent-0",
			INNO_WORKER_ENDPOINT: "http://x:3000",
		}), 3000, resolveId)?.workerId).toBe("inno-agent-0");
	});

	it("rejects missing worker id and conflicts with the static URL map", () => {
		expect(() => resolveRegistryShardIdentity(env({ INNO_DURABLE_SHARD_REGISTRY: "1" }), 3000, resolveId))
			.toThrow(/worker id/);
		expect(() => resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_DURABLE_SHARD_URLS: "{}",
		}), 3000, resolveId)).toThrow(/not both/);
	});

	it("prefers the explicit endpoint, then the URL template, then the hostname fallback", () => {
		expect(resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_WORKER_ENDPOINT: "http://explicit:3000",
			INNO_DURABLE_SHARD_URL_TEMPLATE: "http://{id}.svc:3000",
		}), 3000, resolveId)?.endpoint).toBe("http://explicit:3000");
		expect(resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "inno-0",
			INNO_DURABLE_SHARD_URL_TEMPLATE: "http://{id}.inno-headless:3000",
		}), 3000, resolveId)?.endpoint).toBe("http://inno-0.inno-headless:3000");
		expect(resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
		}), 3000, resolveId)?.endpoint).toBe("http://worker-a:3000");
		expect(() => resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_DURABLE_SHARD_URL_TEMPLATE: "http://fixed:3000",
		}), 3000, resolveId)).toThrow(/\{id\}/);
	});

	it("applies timing overrides and the drain default", () => {
		const identity = resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_WORKER_ENDPOINT: "http://x:3000",
			INNO_WORKER_HEARTBEAT_MS: "1000",
			INNO_WORKER_LEASE_TTL_MS: "4000",
		}), 3000, resolveId);
		expect(identity?.heartbeatMs).toBe(1000);
		expect(identity?.leaseTtlMs).toBe(4000);
		expect(identity?.drainMs).toBe(2000);
		expect(() => resolveRegistryShardIdentity(env({
			INNO_DURABLE_SHARD_REGISTRY: "1",
			INNO_DURABLE_SHARD_ID: "worker-a",
			INNO_WORKER_ENDPOINT: "http://x:3000",
			INNO_WORKER_LEASE_TTL_MS: "-5",
		}), 3000, resolveId)).toThrow(/positive integer/);
	});
});

/** Duck-typed registry for resolver tests — no PostgreSQL involved. */
function fakeRegistry(members: Record<string, WorkerMember>, options?: { fail?: boolean }) {
	const state = {
		calls: 0,
		members,
		fail: options?.fail ?? false,
	};
	const registry = {
		workerId: "worker-a",
		endpoint: "http://worker-a:3000",
		onMembershipChanged: null as (() => void) | null,
		async listMembers() {
			state.calls += 1;
			if (state.fail) throw new Error("pg down");
			return state.members;
		},
	};
	return { registry, state };
}

describe("WorkerTargetResolver", () => {
	it("splits active and endpoint views around draining members", async () => {
		const { registry } = fakeRegistry({
			"worker-a": { endpoint: "http://worker-a:3000", state: "active" },
			"worker-b": { endpoint: "http://worker-b:3000", state: "draining" },
			"worker-c": { endpoint: "http://worker-c:3000", state: "active" },
		});
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resolver = new WorkerTargetResolver(registry as any);
		const members = await resolver.getMembers();
		expect(Object.keys(members.active).sort()).toEqual(["worker-a", "worker-c"]);
		expect(Object.keys(members.endpoints).sort()).toEqual(["worker-a", "worker-b", "worker-c"]);
	});

	it("always resolves the local worker even when its row is missing", async () => {
		const { registry } = fakeRegistry({
			"worker-b": { endpoint: "http://worker-b:3000", state: "active" },
		});
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resolver = new WorkerTargetResolver(registry as any);
		const members = await resolver.getMembers();
		expect(members.active["worker-a"]).toBe("http://worker-a:3000");
		expect(members.endpoints["worker-a"]).toBe("http://worker-a:3000");
	});

	it("caches within the TTL and serves the stale snapshot when PostgreSQL fails", async () => {
		const { registry, state } = fakeRegistry({
			"worker-a": { endpoint: "http://worker-a:3000", state: "active" },
		});
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resolver = new WorkerTargetResolver(registry as any, 60_000);
		await resolver.getMembers();
		await resolver.getMembers();
		expect(state.calls).toBe(1);
		// Force expiry, then failure: the stale snapshot is served.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(resolver as any).cached.at = 0;
		state.fail = true;
		const members = await resolver.getMembers();
		expect(members.endpoints["worker-a"]).toBe("http://worker-a:3000");
	});

	it("drops the cache on membership-change notifications", async () => {
		const { registry, state } = fakeRegistry({
			"worker-a": { endpoint: "http://worker-a:3000", state: "active" },
		});
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resolver = new WorkerTargetResolver(registry as any, 60_000);
		await resolver.getMembers();
		expect(state.calls).toBe(1);
		state.members["worker-b"] = { endpoint: "http://worker-b:3000", state: "active" };
		registry.onMembershipChanged?.();
		// The notification handler refreshes asynchronously — wait a tick.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const members = await resolver.getMembers();
		expect(members.endpoints["worker-b"]).toBe("http://worker-b:3000");
	});
});
