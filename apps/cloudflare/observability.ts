import { LoungeError } from "../../packages/protocol";

export type InvitationSource = "api" | "mcp" | "web";
export type InvitationAccess = "invited" | "member" | "owner";
export type InvitationLinkOperation = "room_invite_link_create" | "room_invite_link_list" | "room_invite_link_revoke";
export type InvitationFailureReason =
  | "account_banned"
  | "github_account_missing"
  | "github_account_not_individual"
  | "github_lookup_unavailable"
  | "github_rate_limited"
  | "invalid_request"
  | "permission_denied"
  | "room_closed"
  | "room_conflict"
  | "room_not_found"
  | "unexpected_internal";

type InvitationEventName =
  | "room_invite_started"
  | "room_invite_completed"
  | "room_invite_failed"
  | "room_invitations_listed"
  | "room_invitations_list_failed"
  | "room_invite_link_create_started"
  | "room_invite_link_create_completed"
  | "room_invite_link_create_failed"
  | "room_invite_link_revoke_started"
  | "room_invite_link_revoke_completed"
  | "room_invite_link_revoke_failed"
  | "room_invite_link_listed"
  | "room_invite_link_list_failed";

export type InvitationLogEvent = {
  event: InvitationEventName;
  request_id: string;
  source: InvitationSource;
  room_id?: string;
  access?: InvitationAccess;
  pending_count?: number;
  link_count?: number;
  invitation_id?: string;
  reason?: InvitationFailureReason;
};

export type InvitationLogLevel = "info" | "warn" | "error";
export type InvitationLogWriter = (level: InvitationLogLevel, event: InvitationLogEvent) => void;

export class InvitationError extends LoungeError {
  constructor(code: string, message: string, readonly reason: InvitationFailureReason) {
    super(code, message);
  }
}

export const writeInvitationLog: InvitationLogWriter = (level, event) => {
  const line = JSON.stringify(event);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

const roomIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const invitationAccess = new Set<InvitationAccess>(["invited", "member", "owner"]);

function roomId(value: unknown) {
  return typeof value === "string" && roomIdPattern.test(value) ? value : undefined;
}

function requestedRoomId(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return roomId((input as Record<string, unknown>).room);
}

export function invitationFailureReason(error: unknown): InvitationFailureReason {
  if (error instanceof InvitationError) return error.reason;
  if (error instanceof LoungeError) {
    switch (error.code) {
      case "forbidden":
      case "membership_required":
        return "permission_denied";
      case "not_found":
        return "room_not_found";
      case "github_unavailable":
        return "github_lookup_unavailable";
      case "conflict":
        return "room_conflict";
      case "invalid_request":
        return "invalid_request";
      default:
        return "unexpected_internal";
    }
  }
  return "unexpected_internal";
}

export function createInvitationDiagnostics(
  operation: "room_invite" | "room_invitations" | InvitationLinkOperation, requestId: string, source: InvitationSource,
  input: unknown, write: InvitationLogWriter = writeInvitationLog,
) {
  const requestedRoom = operation === "room_invitations" ? undefined : requestedRoomId(input);
  const base = (currentRoom = requestedRoom) => ({
    request_id: requestId,
    source,
    ...(currentRoom ? { room_id: currentRoom } : {}),
  });
  const emit = (level: InvitationLogLevel, event: InvitationLogEvent) => write(level, event);

  return {
    started() {
      if (operation === "room_invite") emit("info", { event: "room_invite_started", ...base() });
      if (operation === "room_invite_link_create") emit("info", { event: "room_invite_link_create_started", ...base() });
      if (operation === "room_invite_link_revoke") emit("info", { event: "room_invite_link_revoke_started", ...base() });
    },
    completed(result: unknown) {
      if (operation === "room_invite_link_list") {
        if (!result || typeof result !== "object" || Array.isArray(result) ||
            !Array.isArray((result as { links?: unknown }).links)) {
          throw new InvitationError("internal_error", "Lounge could not complete the operation", "unexpected_internal");
        }
        emit("info", { event: "room_invite_link_listed", ...base(),
          link_count: (result as { links: unknown[] }).links.length });
        return;
      }
      if (operation === "room_invite_link_create" || operation === "room_invite_link_revoke") {
        // Only the opaque management ID is allowlisted; the raw link, its URL,
        // and its hash never reach a diagnostic field.
        const link = result as Record<string, unknown>;
        if (!link || typeof link !== "object" || Array.isArray(link) ||
            typeof link.invitation !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(link.invitation)) {
          throw new InvitationError("internal_error", "Lounge could not complete the operation", "unexpected_internal");
        }
        emit("info", { event: `${operation}_completed` as InvitationEventName, ...base(roomId(link.room) ?? requestedRoom),
          invitation_id: link.invitation });
        return;
      }
      if (operation === "room_invitations") {
        if (!result || typeof result !== "object" || Array.isArray(result) ||
            !Array.isArray((result as { invitations?: unknown }).invitations)) {
          throw new InvitationError("internal_error", "Lounge could not complete the operation", "unexpected_internal");
        }
        emit("info", { event: "room_invitations_listed", ...base(),
          pending_count: (result as { invitations: unknown[] }).invitations.length });
        return;
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new InvitationError("internal_error", "Lounge could not complete the operation", "unexpected_internal");
      }
      const invitation = result as Record<string, unknown>;
      if (typeof invitation.access !== "string" || !invitationAccess.has(invitation.access as InvitationAccess)) {
        throw new InvitationError("internal_error", "Lounge could not complete the operation", "unexpected_internal");
      }
      emit("info", {
        event: "room_invite_completed",
        ...base(roomId(invitation.room) ?? requestedRoom),
        access: invitation.access as InvitationAccess,
      });
    },
    failed(error: unknown) {
      const reason = invitationFailureReason(error);
      const event: InvitationEventName = operation === "room_invite" ? "room_invite_failed"
        : operation === "room_invitations" ? "room_invitations_list_failed"
        : operation === "room_invite_link_create" ? "room_invite_link_create_failed"
        : operation === "room_invite_link_list" ? "room_invite_link_list_failed"
        : "room_invite_link_revoke_failed";
      emit(reason === "unexpected_internal" ? "error" : "warn", {
        event,
        ...base(),
        reason,
      });
    },
  };
}
