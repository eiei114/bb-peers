// Reaching a peer server by more than one address.
//
// A bb server can be reachable several ways at once: bb connect (a relay at
// getbb.app), Tailscale Serve (https://<machine>.<tailnet>.ts.net), a domain
// of its own. This computer joined it at one of them, the one in its machine
// folder's config.json. The rest are learned from the peer's
// /api/v1/system/config, which lists its available routes, and kept in
// peers-routes.json in the same folder, so the provider bridge processes use
// them too.
//
// Requests go to the best route that answers, ranked the way bb ranks routes
// (local network, private overlay such as a tailnet, relay, custom), and move
// to another when it stops answering. Only HTTPS routes are learned: they get
// this computer's machine key. A relay route is used only when it is the one
// this computer joined at, since the relay also needs the per-machine header
// it was given then.
//
// The person can instead pick one kind of route for a peer (Tailscale only,
// bb connect only); that choice is kept in peers-route-choice.json in the same
// folder, and only routes of that kind are used.
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type RouteKind = "local-network" | "private-overlay" | "relay" | "custom";

const KINDS: readonly RouteKind[] = ["local-network", "private-overlay", "relay", "custom"];

export interface PeerRoute {
  url: string;
  /** Request headers for this route: the machine key, and for the joined route whatever else it needs. */
  headers: Record<string, string>;
  kind: RouteKind | null;
  /** What the peer calls it ("bb connect", "Tailscale"); null until learned. */
  name: string | null;
}

/** A route as the peer lists it. Holds no secrets. */
export interface LearnedRoute {
  url: string;
  kind: RouteKind;
  name: string;
}

export interface LearnedRoutes {
  serverId: string;
  routes: LearnedRoute[];
}

export const ROUTES_FILE = "peers-routes.json";
export const CHOICE_FILE = "peers-route-choice.json";
/** A route that answered stays chosen this long, then is checked again in the background. */
const RECHECK_MS = 5 * 60_000;
/** ...and this long while a better-ranked route exists that did not answer. */
const DEGRADED_RECHECK_MS = 60_000;
/** After nothing answered, wait this long before probing every route again. */
const DOWN_RECHECK_MS = 15_000;
const PROBE_TIMEOUT_MS = 4_000;
/** Once some route answers, how long to wait for a better-ranked one. */
const HEAD_START_MS = 800;
const USER_AGENT = "bb-plugin-peers";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`.toLowerCase();
  } catch {
    return url.replace(/\/+$/u, "").toLowerCase();
  }
}

function kindOf(value: unknown): RouteKind | null {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value) ? (value as RouteKind) : null;
}

function rank(route: PeerRoute): number {
  return route.kind === null ? KINDS.length : KINDS.indexOf(route.kind);
}

// ---- Learning --------------------------------------------------------------------

/** The server id and available routes in a peer's /api/v1/system/config answer. */
export function learnedFromConfig(body: unknown): LearnedRoutes | null {
  if (!isObject(body) || typeof body.serverId !== "string" || body.serverId === "") return null;
  const routes: LearnedRoute[] = [];
  const providers = isObject(body.serverAccess) ? body.serverAccess.providers : undefined;
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!isObject(provider) || !isObject(provider.availability)) continue;
    if (provider.availability.status !== "available") continue;
    const kind = kindOf(provider.routeKind);
    if (kind === null) continue;
    const name = typeof provider.displayName === "string" && provider.displayName !== "" ? provider.displayName : kind;
    for (const url of Array.isArray(provider.urls) ? provider.urls : []) {
      if (typeof url !== "string" || !/^https?:\/\//u.test(url)) continue;
      const clean = url.replace(/\/+$/u, "");
      if (routes.some((route) => normalizeUrl(route.url) === normalizeUrl(clean))) continue;
      routes.push({ url: clean, kind, name });
    }
  }
  return { serverId: body.serverId, routes };
}

export async function readLearned(folder: string): Promise<LearnedRoutes | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(folder, ROUTES_FILE), "utf8"));
    if (!isObject(value) || typeof value.serverId !== "string" || !Array.isArray(value.routes)) return null;
    const routes = value.routes.flatMap((route): LearnedRoute[] => {
      if (!isObject(route) || typeof route.url !== "string") return [];
      const kind = kindOf(route.kind);
      if (kind === null) return [];
      return [{ url: route.url, kind, name: typeof route.name === "string" ? route.name : kind }];
    });
    return { serverId: value.serverId, routes };
  } catch {
    return null;
  }
}

/** Save what was learned; true when it differs from what was saved before. */
export async function writeLearned(folder: string, learned: LearnedRoutes): Promise<boolean> {
  const text = `${JSON.stringify({ serverId: learned.serverId, routes: learned.routes }, null, 2)}\n`;
  const file = join(folder, ROUTES_FILE);
  try {
    if ((await readFile(file, "utf8")) === text) return false;
  } catch {
    // not saved yet
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file);
  return true;
}

/** The kind of route chosen for a peer; null when Peers picks whichever answers. */
export async function readChoice(folder: string): Promise<RouteKind | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(folder, CHOICE_FILE), "utf8"));
    return isObject(value) ? kindOf(value.use) : null;
  } catch {
    return null;
  }
}

export async function writeChoice(folder: string, use: RouteKind | null): Promise<void> {
  const file = join(folder, CHOICE_FILE);
  if (use === null) {
    await rm(file, { force: true });
    return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ use }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

/** The ways a peer can be reached, one per kind, best first: what can be chosen. */
export function routeOptions(routes: PeerRoute[]): Array<{ kind: RouteKind; name: string }> {
  const options: Array<{ kind: RouteKind; name: string }> = [];
  for (const route of [...routes].sort((a, b) => rank(a) - rank(b))) {
    if (route.kind === null || options.some((option) => option.kind === route.kind)) continue;
    options.push({ kind: route.kind, name: route.name ?? route.kind });
  }
  return options;
}

/**
 * Every route to try for a peer: the one it joined at (with the headers it
 * was given), then the learned HTTPS routes that need nothing but the machine key.
 */
export function routesFor(joinedUrl: string, joinedHeaders: Record<string, string>, learned: LearnedRoutes | null): PeerRoute[] {
  const joined = normalizeUrl(joinedUrl);
  const same = learned?.routes.find((route) => normalizeUrl(route.url) === joined);
  const routes: PeerRoute[] = [
    { url: joinedUrl, headers: joinedHeaders, kind: same?.kind ?? null, name: same?.name ?? null },
  ];
  const key = joinedHeaders.authorization;
  if (learned === null || key === undefined) return routes;
  for (const route of learned.routes) {
    if (normalizeUrl(route.url) === joined) continue;
    if (route.kind === "relay" || !route.url.startsWith("https://")) continue;
    routes.push({ url: route.url, headers: { authorization: key }, kind: route.kind, name: route.name });
  }
  return routes;
}

// ---- Choosing ----------------------------------------------------------------------

/** What route choosing needs to know about a peer. */
export interface RoutedPeer {
  id: string;
  routes: PeerRoute[];
  /** The peer's bb server id, once learned; a route answering with another id is not this peer. */
  serverId: string | null;
}

interface Choice {
  url: string;
  checkedAt: number;
  /** Nothing answered when it was chosen. */
  down: boolean;
}

const choices = new Map<string, Choice>();
const choosing = new Map<string, Promise<PeerRoute>>();
const listeners = new Set<(peerId: string) => void>();

/** Hear when a peer's chosen route changes. Returns the unsubscribe. */
export function onRouteChange(listener: (peerId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether a route answers as this peer's server. */
async function probe(route: PeerRoute, serverId: string | null): Promise<boolean> {
  try {
    const response = await fetch(`${route.url}/api/v1/system/config`, {
      headers: { ...route.headers, accept: "application/json", "user-agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const body: unknown = await response.json();
    return isObject(body) && typeof body.serverId === "string" && (serverId === null || body.serverId === serverId);
  } catch {
    return false;
  }
}

/** Probe every route at once; the best-ranked that answers, waiting briefly for a better one after the first. */
function firstAnswering(routes: PeerRoute[], serverId: string | null): Promise<PeerRoute | null> {
  const ranked = routes.map((route, order) => ({ route, order })).sort((a, b) => rank(a.route) - rank(b.route) || a.order - b.order);
  return new Promise((resolve) => {
    const answered: Array<boolean | null> = ranked.map(() => null);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      resolve(ranked.find((_, index) => answered[index] === true)?.route ?? null);
    };
    const settle = () => {
      const best = answered.findIndex((value) => value !== false);
      if (best === -1 || answered[best] === true) finish();
      else if (timer === null && answered.includes(true)) timer = setTimeout(finish, HEAD_START_MS);
    };
    ranked.forEach(({ route }, index) => {
      void probe(route, serverId).then((ok) => {
        answered[index] = ok;
        settle();
      });
    });
  });
}

function choose(peer: RoutedPeer): Promise<PeerRoute> {
  const running = choosing.get(peer.id);
  if (running !== undefined) return running;
  const work = (async () => {
    const picked = await firstAnswering(peer.routes, peer.serverId);
    const previous = choices.get(peer.id);
    // Nothing answered: keep the route used before (or the joined one) so the
    // request reports the real error, and try them all again soon.
    const route = picked ?? peer.routes.find((candidate) => candidate.url === previous?.url) ?? peer.routes[0];
    if (route === undefined) throw new Error(`No address for ${peer.id}`);
    choices.set(peer.id, { url: route.url, checkedAt: Date.now(), down: picked === null });
    if (previous?.url !== route.url) {
      for (const listener of listeners) {
        try {
          listener(peer.id);
        } catch {
          // a listener's problem is its own
        }
      }
    }
    return route;
  })().finally(() => choosing.delete(peer.id));
  choosing.set(peer.id, work);
  return work;
}

/** The route to send a request to now. */
export async function routeFor(peer: RoutedPeer): Promise<PeerRoute> {
  const [only] = peer.routes;
  if (only === undefined) throw new Error(`No address for ${peer.id}`);
  if (peer.routes.length === 1) return only;
  const choice = choices.get(peer.id);
  const current = choice === undefined ? undefined : peer.routes.find((route) => route.url === choice.url);
  if (choice === undefined || current === undefined) return choose(peer);
  const age = Date.now() - choice.checkedAt;
  if (choice.down && age > DOWN_RECHECK_MS) return choose(peer);
  // Check again in the background now and then, to move back to a better
  // route; sooner while one is better than the route in use.
  const better = peer.routes.some((route) => rank(route) < rank(current));
  if (age > (better ? DEGRADED_RECHECK_MS : RECHECK_MS)) void choose(peer).catch(() => undefined);
  return current;
}

/** The route in use, without choosing one. */
export function currentRoute(peer: RoutedPeer): PeerRoute | null {
  if (peer.routes.length === 1) return peer.routes[0] ?? null;
  const choice = choices.get(peer.id);
  return choice === undefined ? null : (peer.routes.find((route) => route.url === choice.url) ?? null);
}

/** A request on this route failed in a way that says the route is down: choose again next time. */
export function routeFailed(peer: RoutedPeer, route: PeerRoute): void {
  if (choices.get(peer.id)?.url === route.url) choices.delete(peer.id);
}

/** The peer's routes changed: choose again next time. */
export function forgetRoute(peerId: string): void {
  choices.delete(peerId);
}
