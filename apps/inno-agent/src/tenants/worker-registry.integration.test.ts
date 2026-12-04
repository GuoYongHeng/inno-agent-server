import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { startTemporaryPostgres, type TemporaryPostgres } from "../db/test-postgres.js";
import { migrateAuthDatabase } from "../auth/migration.js";
import { readAuthRuntimeConfig } from "../auth/config.js";
import { WorkerRegistry, WorkerTargetResolver } from "./worker-registry.js";

let database: TemporaryPostgres;
let pool: Pool;
const registries: WorkerRegistry[] = [];

beforeAll(async () => {
	database = await startTemporaryPostgres();
	await migrateAuthDatabase(readAuthRuntimeConfig({
		INNO_AUTH_MODE: "better-auth",
		DATABASE_URL: database.databaseUrl,
		BETTER_AUTH_SECRET: "worker-registry-test-secret-at-least-32-chars",
		BETTER_AUTH_URL: "http://127.0.0.1",
	}));
	pool = new Pool({ connectionString: database.databaseUrl });
});

afterAll(async () => {
	await Promise.all(registries.splice(0).map((registry) => registry.stop().catch(() => undefined)));
	await pool?.end();
	await database?.close();
});

function registry(workerId: string, options?: { heartbeatMs?: number; leaseTtlMs?: number; instanceId?: string }): WorkerRegistry {
	const instance = new WorkerRegistry(pool, {
		workerId,
		endpoint: `http://${workerId}:3000`,
		heartbeatMs: options?.heartbeatMs ?? 200,
		leaseTtlMs: options?.leaseTtlMs ?? 600,
		instanceId: options?.instanceId,
	});
	registries.push(instance);
	return instance;
}

async function rowOf(workerId: string) {
	const rows = await pool.query(
		"SELECT instance_id, endpoint, state, lease_expires_at FROM worker_registry WHERE worker_id = $1",
		[workerId],
	);
	return rows.rows[0] as { instance_id: string; endpoint: string; state: string; lease_expires_at: Date } | undefined;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("condition not met within timeout");
}

describe("worker registry", () => {
	it("creates the table through the numbered migrations", async () => {
		const rows = await pool.query("SELECT to_regclass('worker_registry') AS t");
		expect(rows.rows[0].t).toBe("worker_registry");
	});

	it("registers an active member visible in listMembers", async () => {
		const worker = registry("it-reg-a");
		await worker.start();
		const members = await worker.listMembers();
		expect(members["it-reg-a"]).toEqual({ endpoint: "http://it-reg-a:3000", state: "active" });
		const row = await rowOf("it-reg-a");
		expect(row?.instance_id).toBe(worker.instanceId);
		await worker.stop();
	});

	it("keeps the lease alive while heartbeating and expires after they stop", async () => {
		const worker = registry("it-lease", { heartbeatMs: 100, leaseTtlMs: 400 });
		await worker.start();
		// Survival across several lease periods proves the heartbeat renews.
		await new Promise((resolve) => setTimeout(resolve, 900));
		expect(await rowOf("it-lease")).toBeTruthy();
		// Stop the timer without deleting the row (simulates a dead process).
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		clearInterval((worker as any).heartbeatTimer);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(worker as any).heartbeatTimer = null;
		await waitFor(async () => {
			const members = await worker.listMembers();
			return !("it-lease" in members);
		});
		// The corpse row itself is still there — only the lease gated it out.
		expect(await rowOf("it-lease")).toBeTruthy();
		await worker.stop();
	});

	it("drains then deletes the row on graceful stop", async () => {
		const worker = registry("it-stop", { heartbeatMs: 100, leaseTtlMs: 5_000 });
		await worker.start();
		const stopPromise = worker.stop(300);
		// Mid-stop the row must be draining: excluded from hashing but still resolvable.
		await waitFor(async () => (await rowOf("it-stop"))?.state === "draining");
		await stopPromise;
		expect(await rowOf("it-stop")).toBeUndefined();
	});

	it("re-registers when the row is deleted underneath a live worker", async () => {
		const worker = registry("it-heal", { heartbeatMs: 100, leaseTtlMs: 600 });
		await worker.start();
		await pool.query("DELETE FROM worker_registry WHERE worker_id = 'it-heal'");
		await waitFor(async () => Boolean(await rowOf("it-heal")));
		await worker.stop();
	});

	it("detects an instance collision and lets the second registrant take the row", async () => {
		const first = registry("it-collide", { heartbeatMs: 100, leaseTtlMs: 600 });
		await first.start();
		const second = registry("it-collide", { heartbeatMs: 100, leaseTtlMs: 600 });
		await second.start();
		const row = await rowOf("it-collide");
		expect(row?.instance_id).toBe(second.instanceId);
		await first.stop();
		await second.stop();
	});

	it("refreshes the resolver cache through NOTIFY well ahead of a long TTL", async () => {
		const listener = registry("it-notify-a", { heartbeatMs: 100, leaseTtlMs: 5_000 });
		await listener.start();
		const resolver = new WorkerTargetResolver(listener, 600_000);
		const first = await resolver.getMembers();
		expect(first.endpoints["it-notify-b"]).toBeUndefined();
		const joined = registry("it-notify-b", { heartbeatMs: 100, leaseTtlMs: 5_000 });
		await joined.start();
		await waitFor(async () => {
			const members = await resolver.getMembers();
			return Boolean(members.endpoints["it-notify-b"]);
		}, 4_000);
		await joined.stop();
		await listener.stop();
	});
});
