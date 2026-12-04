import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { logger } from "../logger.js";
import { setGauge } from "../utils/metrics.js";

/**
 * PostgreSQL-backed dynamic worker membership for durable sharding.
 * See docs/WORKER_REGISTRY_DESIGN.md.
 *
 * Workers register themselves on boot, heartbeat their lease, and drain +
 * delete their row on graceful shutdown; dead workers expire with the lease.
 * This table only feeds membership discovery and endpoint resolution —
 * ownership correctness never depends on it (the per-session advisory lock
 * remains the authority), so registration conflicts and stale reads degrade
 * to noise, not corruption.
 */

export type WorkerState = "active" | "draining";

export interface WorkerMember {
	endpoint: string;
	state: WorkerState;
}

export interface WorkerRegistryOptions {
	workerId: string;
	endpoint: string;
	/** Stable per-process identity; distinguishes a restarted worker from an
	 * impostor claiming the same worker_id. Defaults to a fresh UUID. */
	instanceId?: string;
	heartbeatMs?: number;
	leaseTtlMs?: number;
}

const DEFAULT_HEARTBEAT_MS = 5_000;
const DEFAULT_LEASE_TTL_MS = 15_000;
const NOTIFY_CHANNEL = "worker_registry";

export class WorkerRegistry {
	private readonly pool: Pool;
	readonly workerId: string;
	readonly endpoint: string;
	readonly instanceId: string;
	private readonly heartbeatMs: number;
	private readonly leaseTtlMs: number;
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private listenClient: PoolClient | null = null;
	private stopped = false;
	/** Fired (synchronously) when a registry NOTIFY arrives — the resolver
	 * hooks this to invalidate its cache ahead of the polling TTL. */
	onMembershipChanged: (() => void) | null = null;

	constructor(pool: Pool, options: WorkerRegistryOptions) {
		this.pool = pool;
		this.workerId = options.workerId;
		this.endpoint = options.endpoint;
		this.instanceId = options.instanceId ?? randomUUID();
		this.heartbeatMs = Math.max(500, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
		this.leaseTtlMs = Math.max(this.heartbeatMs * 2, options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
	}

	/** Register this worker and start the heartbeat + NOTIFY subscription.
	 * Throws when PostgreSQL is unreachable — callers fail the boot. */
	async start(): Promise<void> {
		await this.register();
		this.heartbeatTimer = setInterval(() => {
			void this.heartbeat().catch((err) => {
				logger.warn({ err, workerId: this.workerId }, "worker registry heartbeat failed");
			});
		}, this.heartbeatMs);
		this.heartbeatTimer.unref();
		// Awaited so that once start() resolves the subscription is active (or
		// known-failed) — LISTEN missing notifications fired by peers that
		// register immediately after us would silently delay convergence to the
		// polling TTL. A subscription failure never blocks boot.
		try {
			await this.subscribe();
		} catch (err) {
			logger.warn({ err, workerId: this.workerId }, "worker registry LISTEN subscription failed; falling back to TTL polling");
		}
	}

	private async register(): Promise<void> {
		// Advisory conflict detection: a live row with a different instance_id
		// means a name collision (rolling update overlap or misconfiguration).
		// We log loudly but still upsert — fencing for sessions is the advisory
		// lock, and refusing to boot would just extend the outage.
		const existing = await this.pool.query<{ instance_id: string; lease_expires_at: Date }>(
			"SELECT instance_id, lease_expires_at FROM worker_registry WHERE worker_id = $1",
			[this.workerId],
		);
		const row = existing.rows[0];
		if (row && row.instance_id !== this.instanceId && new Date(row.lease_expires_at) > new Date()) {
			logger.error({
				workerId: this.workerId,
				existingInstance: row.instance_id,
				ownInstance: this.instanceId,
			}, "worker registry id collision: another live instance claims this worker id");
		}
		await this.pool.query(
			`INSERT INTO worker_registry (worker_id, instance_id, endpoint, state, lease_expires_at)
			 VALUES ($1, $2, $3, 'active', now() + ($4 || ' milliseconds')::interval)
			 ON CONFLICT (worker_id) DO UPDATE SET
				instance_id = EXCLUDED.instance_id,
				endpoint = EXCLUDED.endpoint,
				state = 'active',
				last_heartbeat_at = now(),
				lease_expires_at = EXCLUDED.lease_expires_at`,
			[this.workerId, this.instanceId, this.endpoint, String(this.leaseTtlMs)],
		);
		await this.notify();
		logger.info({ workerId: this.workerId, endpoint: this.endpoint, instanceId: this.instanceId }, "worker registered");
	}

	private async heartbeat(): Promise<void> {
		const result = await this.pool.query(
			`UPDATE worker_registry
			 SET last_heartbeat_at = now(), lease_expires_at = now() + ($2 || ' milliseconds')::interval
			 WHERE worker_id = $1 AND instance_id = $3`,
			[this.workerId, String(this.leaseTtlMs), this.instanceId],
		);
		if ((result.rowCount ?? 0) === 0) {
			// Our row vanished or was overwritten by an impostor: re-register so
			// the membership view heals instead of silently dropping this worker.
			logger.error({ workerId: this.workerId, instanceId: this.instanceId }, "worker registry row lost; re-registering");
			await this.register();
			return;
		}
		// Cheap janitor: clear rows dead for over an hour so the table does not
		// accumulate corpses. Runs on roughly one heartbeat in twenty.
		if (Math.random() < 0.05) {
			await this.pool.query(
				"DELETE FROM worker_registry WHERE lease_expires_at < now() - interval '1 hour'",
			).catch(() => { /* best effort */ });
		}
	}

	/** LISTEN on the membership channel. Best effort: if the connection drops
	 * we stop trying — TTL polling in the resolver is the semantic fallback. */
	private async subscribe(): Promise<void> {
		if (this.stopped) return;
		this.listenClient = await this.pool.connect();
		this.listenClient.on("notification", (msg) => {
			if (msg.channel !== NOTIFY_CHANNEL) return;
			try { this.onMembershipChanged?.(); } catch { /* listener errors are theirs */ }
		});
		this.listenClient.on("error", (err) => {
			logger.warn({ err, workerId: this.workerId }, "worker registry LISTEN connection error");
		});
		await this.listenClient.query(`LISTEN ${NOTIFY_CHANNEL}`);
	}

	private async notify(): Promise<void> {
		await this.pool.query("SELECT pg_notify($1, $2)", [NOTIFY_CHANNEL, this.workerId]).catch((err) => {
			logger.warn({ err, workerId: this.workerId }, "worker registry NOTIFY failed");
		});
	}

	/**
	 * Graceful shutdown: mark draining (stop receiving new tenant assignments
	 * while the endpoint stays resolvable for in-flight forwards), wait the
	 * drain window, then delete the row. Idempotent; PostgreSQL failures are
	 * logged and skipped so shutdown is never blocked.
	 */
	async stop(drainDeadlineMs = 0): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		try {
			const drained = await this.pool.query(
				"UPDATE worker_registry SET state = 'draining' WHERE worker_id = $1 AND instance_id = $2",
				[this.workerId, this.instanceId],
			);
			if ((drained.rowCount ?? 0) > 0) {
				await this.notify();
				logger.info({ workerId: this.workerId, drainMs: drainDeadlineMs }, "worker draining: leaving the hash ring, endpoint stays resolvable");
				if (drainDeadlineMs > 0) {
					await new Promise((resolve) => setTimeout(resolve, drainDeadlineMs));
				}
			}
			await this.pool.query(
				"DELETE FROM worker_registry WHERE worker_id = $1 AND instance_id = $2",
				[this.workerId, this.instanceId],
			);
			await this.notify();
		} catch (err) {
			logger.warn({ err, workerId: this.workerId }, "worker registry deregistration failed");
		} finally {
			if (this.listenClient) {
				// UNLISTEN before releasing: LISTEN state sticks to the connection,
				// and returning a subscribed connection to the pool would leak
				// notifications into whoever borrows it next.
				try { await this.listenClient.query(`UNLISTEN ${NOTIFY_CHANNEL}`); } catch { /* connection already gone */ }
				try { this.listenClient.release(); } catch { /* already gone */ }
				this.listenClient = null;
			}
		}
		logger.info({ workerId: this.workerId }, "worker deregistered");
	}

	/** Every member whose lease has not expired, keyed by worker id. */
	async listMembers(): Promise<Record<string, WorkerMember>> {
		const rows = await this.pool.query<{ worker_id: string; endpoint: string; state: WorkerState }>(
			"SELECT worker_id, endpoint, state FROM worker_registry WHERE lease_expires_at > now()",
		);
		const members: Record<string, WorkerMember> = {};
		for (const row of rows.rows) members[row.worker_id] = { endpoint: row.endpoint, state: row.state };
		return members;
	}
}

export interface WorkerMemberSet {
	/** state='active' members: participate in tenant hashing. */
	active: Readonly<Record<string, string>>;
	/** All unexpired members (incl. draining): endpoints resolvable for
	 * hint-following and forwarding. */
	endpoints: Readonly<Record<string, string>>;
}

/**
 * TTL-cached read side of the registry for the routing hot path. Invalidates
 * early on registry NOTIFY; falls back to the last good snapshot when
 * PostgreSQL hiccups (stale-if-error) since every consumer already tolerates
 * hints that point at dead workers.
 */
export class WorkerTargetResolver {
	private readonly registry: WorkerRegistry;
	private readonly cacheTtlMs: number;
	private cached: { at: number; members: Record<string, WorkerMember> } | null = null;
	private refreshing: Promise<Record<string, WorkerMember>> | null = null;

	constructor(registry: WorkerRegistry, cacheTtlMs = 3_000) {
		this.registry = registry;
		this.cacheTtlMs = cacheTtlMs;
		registry.onMembershipChanged = () => {
			this.cached = null;
			void this.refresh().catch(() => { /* next read retries */ });
		};
	}

	async getMembers(): Promise<WorkerMemberSet> {
		const members = await this.members();
		// The local worker always resolves and hashes itself: even if its row
		// was just deleted by mistake (or it is mid-drain), local requests must
		// remain servable — hashing oneself out of the membership would strand
		// local traffic onto peers that may not exist yet.
		const endpoints: Record<string, string> = {};
		const active: Record<string, string> = {};
		for (const [id, member] of Object.entries(members)) {
			endpoints[id] = member.endpoint;
			if (member.state === "active") active[id] = member.endpoint;
		}
		endpoints[this.registry.workerId] = this.registry.endpoint;
		active[this.registry.workerId] = this.registry.endpoint;
		return { active, endpoints };
	}

	private async members(): Promise<Record<string, WorkerMember>> {
		const now = Date.now();
		if (this.cached && now - this.cached.at < this.cacheTtlMs) return this.cached.members;
		try {
			return await this.refresh();
		} catch (err) {
			if (this.cached) {
				logger.warn({ err }, "worker registry refresh failed; serving stale membership");
				return this.cached.members;
			}
			throw err;
		}
	}

	private async refresh(): Promise<Record<string, WorkerMember>> {
		if (this.refreshing) return this.refreshing;
		this.refreshing = (async () => {
			try {
				const members = await this.registry.listMembers();
				if (this.cached) diffMembership(this.cached.members, members);
				this.cached = { at: Date.now(), members };
				setGauge("inno_workers_active", Object.values(members).filter((m) => m.state === "active").length);
				return members;
			} finally {
				this.refreshing = null;
			}
		})();
		return this.refreshing;
	}
}

function diffMembership(before: Record<string, WorkerMember>, after: Record<string, WorkerMember>): void {
	for (const id of Object.keys(after)) {
		if (!before[id]) logger.info({ workerId: id, endpoint: after[id]!.endpoint }, "worker joined");
		else if (before[id]!.state !== after[id]!.state) logger.info({ workerId: id, state: after[id]!.state }, "worker state changed");
	}
	for (const id of Object.keys(before)) {
		if (!after[id]) logger.info({ workerId: id }, "worker left");
	}
}

/** Registry mode configuration, resolved from the environment. */
export interface RegistryShardIdentity {
	workerId: string;
	endpoint: string;
	heartbeatMs?: number;
	leaseTtlMs?: number;
	drainMs: number;
}

/**
 * Resolve registry-mode identity and self endpoint from the environment.
 * Returns null when registry mode is off. Throws on invalid combinations.
 * Endpoint precedence: INNO_WORKER_ENDPOINT, then the shard URL template
 * expanded with the local id, then http://HOSTNAME:port with a warning.
 */
export function resolveRegistryShardIdentity(
	env: NodeJS.ProcessEnv,
	port: number,
	resolveWorkerId: (env: NodeJS.ProcessEnv) => string,
): RegistryShardIdentity | null {
	const flag = env.INNO_DURABLE_SHARD_REGISTRY?.trim().toLowerCase();
	if (flag !== "1" && flag !== "true" && flag !== "yes") return null;
	if (env.INNO_DURABLE_SHARD_URLS?.trim()) {
		throw new Error("Use either INNO_DURABLE_SHARD_REGISTRY or INNO_DURABLE_SHARD_URLS, not both");
	}
	const workerId = resolveWorkerId(env);
	if (!workerId) {
		throw new Error("INNO_DURABLE_SHARD_REGISTRY requires a worker id (INNO_DURABLE_SHARD_ID or HOSTNAME)");
	}
	const explicit = env.INNO_WORKER_ENDPOINT?.trim();
	const template = env.INNO_DURABLE_SHARD_URL_TEMPLATE?.trim();
	let endpoint: string;
	if (explicit) {
		endpoint = explicit;
	} else if (template) {
		if (!template.includes("{id}")) throw new Error("INNO_DURABLE_SHARD_URL_TEMPLATE must contain a {id} placeholder");
		endpoint = template.split("{id}").join(workerId);
	} else {
		endpoint = `http://${workerId}:${port}`;
		logger.warn({ workerId, endpoint }, "INNO_WORKER_ENDPOINT unset; advertising hostname-derived endpoint — verify peers can resolve it");
	}
	return {
		workerId,
		endpoint,
		heartbeatMs: parsePositiveInt(env.INNO_WORKER_HEARTBEAT_MS),
		leaseTtlMs: parsePositiveInt(env.INNO_WORKER_LEASE_TTL_MS),
		drainMs: parsePositiveInt(env.INNO_WORKER_DRAIN_MS) ?? 2_000,
	};
}

function parsePositiveInt(raw: string | undefined): number | undefined {
	if (!raw?.trim()) return undefined;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value) || value <= 0) throw new Error(`Expected a positive integer, got ${raw}`);
	return value;
}
