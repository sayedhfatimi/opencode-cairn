import {
  asSessionId,
  asTurnId,
  type SessionId,
  sanitizeIdSegment,
  type TurnId,
} from "@sayedhfatimi/cairn/core";

/** Fallback cairn id segment for an OpenCode sessionID that is empty after sanitising. */
const SESSION_ID_FALLBACK = "opencode-session";

/** Fallback cairn id segment for an OpenCode tool-call id that is empty after sanitising. */
export const TOOL_CALL_ID_FALLBACK = "tool";

/** Maps an OpenCode sessionID to its cairn SessionId (`/` is reserved by the ArchiveRef grammar). */
export function toCairnSessionId(sessionID: string): SessionId {
  return asSessionId(sanitizeIdSegment(sessionID, SESSION_ID_FALLBACK));
}

/** Sanitised cairn tool-call id segment for an OpenCode tool-call / tool-result part id. */
export function toCairnToolCallIdSegment(partId: string): string {
  return sanitizeIdSegment(partId, TOOL_CALL_ID_FALLBACK);
}

const OPENCODE_TURN_ID_RE = /^oc-t(\d+)-m(\d+)$/;

/** TurnId of a turn converted from the OpenCode message at `msgIndex`: `oc-t<seq>-m<msgIndex>`. */
export function formatOpenCodeTurnId(
  turnSeq: number,
  msgIndex: number,
): TurnId {
  return asTurnId(`oc-t${turnSeq}-m${msgIndex}`);
}

/** TurnId of the trailing assistant reply synced on a human close: `oc-t<seq>-close-final`. */
export function formatCloseFinalTurnId(turnSeq: number): TurnId {
  return asTurnId(`oc-t${turnSeq}-close-final`);
}

/** Parses an `oc-t<seq>-m<msgIndex>` TurnId; null for any other format. */
export function parseOpenCodeTurnId(
  turnId: string,
): { readonly turnSeq: number; readonly msgIndex: number } | null {
  const m = OPENCODE_TURN_ID_RE.exec(turnId);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const turnSeq = Number.parseInt(m[1], 10);
  const msgIndex = Number.parseInt(m[2], 10);
  if (
    !Number.isSafeInteger(turnSeq) ||
    turnSeq < 0 ||
    !Number.isSafeInteger(msgIndex) ||
    msgIndex < 0
  ) {
    return null;
  }
  return { turnSeq, msgIndex };
}

const OPENCODE_CLOSE_FINAL_TURN_ID_RE = /^oc-t(\d+)-close-final$/;

/** Parses an `oc-t<seq>-close-final` TurnId's sequence number; null for any other format. */
export function parseCloseFinalTurnSeq(turnId: string): number | null {
  const m = OPENCODE_CLOSE_FINAL_TURN_ID_RE.exec(turnId);
  if (m === null || m[1] === undefined) return null;
  const turnSeq = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(turnSeq) && turnSeq >= 0 ? turnSeq : null;
}
