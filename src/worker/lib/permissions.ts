export const ROLES = ["owner", "admin", "manager", "agent", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type Capability =
  | "billing.manage"
  | "company.manage"
  | "channels.manage"
  | "members.manage"
  | "departments.manage"
  | "automations.manage"
  | "conversations.viewAll"
  | "conversations.reassign"
  | "messages.send"
  | "contacts.write"
  | "deals.write"
  | "reports.view"
  | "audit.view";

const MATRIX: Record<Role, Capability[]> = {
  owner: [
    "billing.manage", "company.manage", "channels.manage", "members.manage", "departments.manage",
    "automations.manage", "conversations.viewAll", "conversations.reassign", "messages.send",
    "contacts.write", "deals.write", "reports.view", "audit.view",
  ],
  admin: [
    "company.manage", "channels.manage", "members.manage", "departments.manage", "automations.manage",
    "conversations.viewAll", "conversations.reassign", "messages.send", "contacts.write", "deals.write",
    "reports.view", "audit.view",
  ],
  manager: [
    "automations.manage", "conversations.viewAll", "conversations.reassign", "messages.send",
    "contacts.write", "deals.write", "reports.view",
  ],
  agent: ["messages.send", "contacts.write", "deals.write"],
  viewer: [],
};

export function can(role: Role, capability: Capability): boolean {
  return MATRIX[role].includes(capability);
}

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/** Owners can grant any role; admins can grant up to admin but never owner. */
export function canGrantRole(actor: Role, target: Role): boolean {
  if (actor === "owner") return true;
  if (actor === "admin") return target !== "owner";
  return false;
}

/**
 * Whether a user may see a conversation. Users who can view all see everything in
 * their company; everyone else sees chats in their departments or assigned to them.
 */
export function canSeeConversation(
  user: { role: Role; userId: string; departmentIds: string[] },
  conversation: { department_id: string | null; assigned_user_id: string | null },
): boolean {
  if (can(user.role, "conversations.viewAll")) return true;
  if (conversation.assigned_user_id === user.userId) return true;
  return conversation.department_id !== null && user.departmentIds.includes(conversation.department_id);
}

/** Department leads can reassign chats inside the departments they lead. */
export function canReassign(
  user: { role: Role; leadDepartmentIds: string[] },
  conversation: { department_id: string | null },
): boolean {
  if (can(user.role, "conversations.reassign")) return true;
  return conversation.department_id !== null && user.leadDepartmentIds.includes(conversation.department_id);
}
