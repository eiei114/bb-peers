// Turning a peer server's thread events back into the delta grammar a local
// bb thread is built from. The peer's events are already assembled
// ThreadEvents (item/started, item/agentMessage/delta, item/completed,
// turn/input/accepted, turn/completed, ...). The deltas use the assembler's
// current-turn mode: one turn open at a time, opened with turn.open and
// settled with turn.boundary, so accepted input drains right after the turn
// starts. Items keep the peer's item ids as provider keys, which is how the
// runtime maps an approval's subject back to the local item.
import {
  deltaItemShapeSchema,
  deltaPresentationSchema,
  type DeltaItemShape,
  type DeltaPresentation,
  type ThreadDelta,
} from "@get-bb/plugin-sdk/provider-bridge";

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function defined<T extends Json>(value: T): T {
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  return value;
}

/** A peer's ThreadEvent item as a delta item shape, or a generic tool row. */
export function toDeltaItem(item: Json): DeltaItemShape {
  const type = str(item.type) ?? "unknown";
  let shape: Json;
  switch (type) {
    case "commandExecution":
    case "command":
      shape = defined({
        type: "command",
        command: str(item.command) ?? "",
        cwd: str(item.cwd) ?? "",
        description: str(item.description),
        aggregatedOutput: str(item.aggregatedOutput),
        exitCode: num(item.exitCode),
        durationMs: num(item.durationMs),
      });
      break;
    case "toolCall":
    case "tool":
    case "mcpToolCall":
      shape = defined({
        type: "tool",
        tool: str(item.tool) ?? str(item.name) ?? "tool",
        server: str(item.server),
        args: item.arguments ?? item.args,
        result: item.result,
        error: str(item.error),
        durationMs: num(item.durationMs),
      });
      break;
    case "fileChange": {
      const changes = (Array.isArray(item.changes) ? item.changes : []).filter(isObject).map((change) =>
        defined({
          path: str(change.path) ?? "",
          kind: change.kind === "add" || change.kind === "delete" ? change.kind : "update",
          movePath: str(change.movePath),
          diff: str(change.diff),
          oldText: str(change.oldText),
          newText: str(change.newText),
        }),
      );
      shape = { type: "fileChange", changes };
      break;
    }
    case "agentMessage":
      shape = { type: "agentMessage", text: str(item.text) ?? "" };
      break;
    case "reasoning":
      shape = {
        type: "reasoning",
        summary: (Array.isArray(item.summary) ? item.summary : []).filter((part) => typeof part === "string"),
        content: (Array.isArray(item.content) ? item.content : []).filter((part) => typeof part === "string"),
      };
      break;
    case "plan":
      shape = { type: "plan", text: str(item.text) ?? "" };
      break;
    case "webSearch": {
      const queries = Array.isArray(item.queries)
        ? item.queries.filter((query) => typeof query === "string")
        : [str(item.query) ?? ""];
      shape = { type: "webSearch", queries: queries.length > 0 ? queries : [""] };
      break;
    }
    case "webFetch":
      shape = {
        type: "webFetch",
        url: str(item.url) ?? "",
        prompt: str(item.prompt) ?? null,
        pattern: str(item.pattern) ?? null,
      };
      break;
    case "imageView":
      shape = { type: "imageView", path: str(item.path) ?? "" };
      break;
    case "fileRead":
      shape = defined({ type: "fileRead", path: str(item.path) ?? "", cmd: str(item.cmd) });
      break;
    case "search":
      shape = defined({
        type: "search",
        mode: item.mode,
        query: str(item.query) ?? "",
        path: str(item.path),
        cmd: str(item.cmd),
      });
      break;
    case "compaction":
      shape = { type: "compaction" };
      break;
    default: {
      // Kinds only the peer's plugins may emit (extensions) or that this
      // bb does not know: keep them visible as a generic tool row.
      const { id: _id, presentation: _presentation, status: _status, ...rest } = item;
      shape = { type: "tool", tool: type, args: rest };
    }
  }
  const parsed = deltaItemShapeSchema.safeParse(shape);
  if (parsed.success) return parsed.data;
  const { id: _id, presentation: _presentation, ...rest } = item;
  return { type: "tool", tool: type, args: rest };
}

/** The peer's row presentation, unless it names a plugin glyph this bb would reject. */
export function toPresentation(value: unknown): DeltaPresentation | undefined {
  if (!isObject(value)) return undefined;
  const icon = isObject(value.icon) ? value.icon : null;
  const glyph = icon === null ? undefined : str(icon.glyph);
  const candidate = glyph !== undefined && glyph.includes("/") ? { ...value, icon: { glyph: "Puzzle" } } : value;
  const parsed = deltaPresentationSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function itemStatus(item: Json): "completed" | "failed" | "interrupted" {
  const status = str(item.status);
  if (status === "failed" || status === "declined") return "failed";
  if (status === "interrupted") return "interrupted";
  return "completed";
}

export function turnStatus(value: unknown): "completed" | "failed" | "interrupted" {
  return value === "failed" || value === "interrupted" ? value : "completed";
}

/** The text of a prompt input list (attachments become their file names). */
export function inputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  const parts: string[] = [];
  for (const item of input) {
    if (!isObject(item)) continue;
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "localImage" || item.type === "localFile" || item.type === "image") {
      const name = str(item.name) ?? str(item.path)?.split(/[\\/]/u).at(-1) ?? str(item.url) ?? "file";
      parts.push(`[${name}]`);
    }
  }
  return parts.join("\n").trim();
}

/** Peer item kinds the local timeline already shows another way. */
const SKIPPED_ITEMS = new Set(["userMessage"]);

const TEXT_DELTA_CHANNELS: Record<string, "agentMessage" | "reasoningText" | "reasoningSummary" | "plan"> = {
  "item/agentMessage/delta": "agentMessage",
  "item/reasoning/textDelta": "reasoningText",
  "item/reasoning/summaryTextDelta": "reasoningSummary",
  "item/plan/delta": "plan",
};

const OUTPUT_DELTA_CHANNELS: Record<string, "command" | "fileChange"> = {
  "item/commandExecution/outputDelta": "command",
  "item/fileChange/outputDelta": "fileChange",
};

export interface RemoteEvent {
  seq: number;
  type: string;
  turnId: string | null;
  data: Json;
}

export function toRemoteEvent(value: unknown): RemoteEvent | null {
  if (!isObject(value)) return null;
  const seq = num(value.seq);
  const type = str(value.type);
  if (seq === undefined || type === undefined) return null;
  const scope = isObject(value.scope) ? value.scope : null;
  return {
    seq,
    type,
    turnId: scope !== null && scope.kind === "turn" ? (str(scope.turnId) ?? null) : null,
    data: isObject(value.data) ? value.data : {},
  };
}

/** Per-thread state of the translation. */
export interface Translator {
  /** The peer turn currently open locally. */
  openTurn: string | null;
  /** Peer request ids that carry a local turn/start or steer: local clientRequestId. */
  localRequests: Map<string, string>;
  /** Messages this bridge sent that the peer has not dispatched yet (queued there). */
  pendingTexts: { text: string; clientRequestId: string }[];
  /** Peer request ids of messages typed on the peer: their text. */
  remoteInputs: Map<string, string>;
  /**
   * The first peer turn settles the local thread's first message: the
   * message itself when this side started the peer thread, or a mirror's
   * hidden attach message, where the peer's own first message still shows.
   */
  firstTurn: { clientRequestId: string | null; keepPeerText: boolean } | null;
  /** Skip streaming deltas for history up to this seq. */
  catchUpUntil: number;
  /** Interaction lifecycle seen since the last check. */
  interactionsChanged: boolean;
}

export function newTranslator(): Translator {
  return {
    openTurn: null,
    localRequests: new Map(),
    pendingTexts: [],
    remoteInputs: new Map(),
    firstTurn: null,
    catchUpUntil: 0,
    interactionsChanged: false,
  };
}

function takePendingText(state: Translator, text: string): string | undefined {
  const index = state.pendingTexts.findIndex((entry) => entry.text === text);
  if (index === -1) return undefined;
  const [entry] = state.pendingTexts.splice(index, 1);
  return entry?.clientRequestId;
}

function openTurn(state: Translator, turnId: string, input: { local?: string; text?: string } | null): ThreadDelta[] {
  const out: ThreadDelta[] = [];
  if (state.openTurn === turnId) return out;
  if (state.openTurn !== null) {
    // The peer moved on without settling the previous turn here.
    out.push({ kind: "turn.boundary", status: "completed" });
  }
  if (input?.local !== undefined) {
    // Accepted input waits for the next turn.open, which drains it right
    // after the turn's start.
    out.push({ kind: "input.accepted", clientRequestId: input.local as never });
  }
  out.push({ kind: "turn.open" });
  if (input?.text !== undefined && input.text !== "") out.push({ kind: "input.provider", text: input.text });
  state.openTurn = turnId;
  return out;
}

/** Open the turn an item or delta belongs to when nothing opened it yet. */
function ensureTurn(state: Translator, turnId: string | null): ThreadDelta[] {
  if (turnId === null || state.openTurn === turnId) return [];
  return openTurn(state, turnId, null);
}

export function translate(state: Translator, event: RemoteEvent): ThreadDelta[] {
  const { data, turnId } = event;
  const history = event.seq <= state.catchUpUntil;
  switch (event.type) {
    case "client/turn/requested": {
      const requestId = str(data.requestId);
      if (requestId === undefined) return [];
      // Messages this bridge sent come back as the peer's own requests;
      // they are recognised by their text.
      const text = inputText(data.input);
      const byText = takePendingText(state, text);
      if (byText !== undefined) state.localRequests.set(requestId, byText);
      else state.remoteInputs.set(requestId, text);
      return [];
    }
    case "turn/input/accepted": {
      if (turnId === null) return [];
      const requestId = str(data.clientRequestId) ?? "";
      const local = state.localRequests.get(requestId);
      const text = state.remoteInputs.get(requestId) ?? "";
      state.localRequests.delete(requestId);
      state.remoteInputs.delete(requestId);
      if (state.openTurn === turnId) {
        // A steer into the open turn.
        if (local !== undefined) {
          return [{ kind: "input.accepted", clientRequestId: local as never }];
        }
        return text === "" ? [] : [{ kind: "input.provider", text }];
      }
      if (local !== undefined) return openTurn(state, turnId, { local });
      if (state.firstTurn !== null) {
        const first = state.firstTurn;
        state.firstTurn = null;
        return openTurn(state, turnId, {
          ...(first.clientRequestId === null ? {} : { local: first.clientRequestId }),
          ...(first.keepPeerText ? { text } : {}),
        });
      }
      return openTurn(state, turnId, { text });
    }
    case "item/started": {
      const item = isObject(data.item) ? data.item : null;
      const id = item === null ? undefined : str(item.id);
      if (item === null || id === undefined || turnId === null || SKIPPED_ITEMS.has(str(item.type) ?? "")) return [];
      const presentation = toPresentation(item.presentation);
      return [
        ...ensureTurn(state, turnId),
        {
          kind: "item.open",
          key: { providerItemId: id },
          item: toDeltaItem(item),
          ...(presentation === undefined ? {} : { presentation }),
        },
      ];
    }
    case "item/completed": {
      const item = isObject(data.item) ? data.item : null;
      const id = item === null ? undefined : str(item.id);
      if (item === null || id === undefined || turnId === null || SKIPPED_ITEMS.has(str(item.type) ?? "")) return [];
      const presentation = toPresentation(item.presentation);
      const shape = toDeltaItem(item);
      return [
        ...ensureTurn(state, turnId),
        {
          kind: "item.close",
          key: { providerItemId: id },
          status: itemStatus(item),
          item: shape,
          ...(presentation === undefined ? {} : { presentation }),
          ...(shape.type === "command" && shape.exitCode !== undefined ? { exitCode: shape.exitCode } : {}),
          ...(shape.type === "command" && shape.aggregatedOutput !== undefined
            ? { aggregatedOutput: shape.aggregatedOutput }
            : {}),
          ...(item.approvalStatus === "denied" ? { approvalStatus: "denied" as const } : {}),
        },
      ];
    }
    case "turn/completed": {
      // A turn this side never saw open (it settled while no session was
      // bound here) has nothing left to settle.
      if (turnId === null || state.openTurn !== turnId) return [];
      const status = turnStatus(data.status);
      const error = isObject(data.error) ? str(data.error.message) : str(data.error);
      const checkpoint = str(data.providerCheckpointId);
      state.openTurn = null;
      return [
        {
          kind: "turn.boundary",
          status,
          ...(error === undefined ? {} : { error: { message: error } }),
          ...(checkpoint === undefined || checkpoint === "" ? {} : { providerCheckpointId: checkpoint }),
        },
      ];
    }
    case "thread/tokenUsage/updated": {
      const usage = isObject(data.tokenUsage) ? data.tokenUsage : null;
      if (history || usage === null || !isObject(usage.total) || !isObject(usage.last)) return [];
      return [
        {
          kind: "usage",
          total: usage.total,
          last: usage.last,
          modelContextWindow: num(usage.modelContextWindow) ?? null,
        } as unknown as ThreadDelta,
      ];
    }
    case "system/interaction/lifecycle":
      if (!history) state.interactionsChanged = true;
      return [];
    default: {
      if (history) return [];
      const textChannel = TEXT_DELTA_CHANNELS[event.type];
      const itemId = str(data.itemId);
      if (textChannel !== undefined && itemId !== undefined && turnId !== null) {
        const text = str(data.delta) ?? "";
        if (text === "") return [];
        return [
          ...ensureTurn(state, turnId),
          { kind: "item.textDelta", key: { providerItemId: itemId }, channel: textChannel, text },
        ];
      }
      const outputChannel = OUTPUT_DELTA_CHANNELS[event.type];
      if (outputChannel !== undefined && itemId !== undefined && turnId !== null) {
        const text = str(data.delta) ?? "";
        if (text === "") return [];
        return [
          ...ensureTurn(state, turnId),
          {
            kind: "item.outputDelta",
            key: { providerItemId: itemId },
            channel: outputChannel,
            text,
          },
        ];
      }
      return [];
    }
  }
}
