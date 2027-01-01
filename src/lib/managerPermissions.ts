export const MANAGER_PERMISSION_KEYS = [
  "viewOrders",
  "manageOrders",
  "viewDashboard",
  "manageAvailability",
  "viewReports",
  "manageMenuAvailability",
] as const;

export type ManagerPermission = typeof MANAGER_PERMISSION_KEYS[number];
export type ManagerPermissions = Record<ManagerPermission, boolean>;

export const DEFAULT_MANAGER_PERMISSIONS: ManagerPermissions = {
  viewOrders: true,
  manageOrders: false,
  viewDashboard: true,
  manageAvailability: false,
  viewReports: false,
  manageMenuAvailability: false,
};

export function normalizeManagerPermissions(value: Partial<Record<ManagerPermission, unknown>> | undefined): ManagerPermissions {
  const next = { ...DEFAULT_MANAGER_PERMISSIONS };
  if (!value) return next;
  for (const key of MANAGER_PERMISSION_KEYS) {
    if (typeof value[key] === "boolean") next[key] = value[key] as boolean;
  }
  if (next.manageOrders) next.viewOrders = true;
  return next;
}

export function hasManagerPermission(permissions: Partial<ManagerPermissions> | null | undefined, permission: ManagerPermission): boolean {
  return permissions?.[permission] === true;
}

export function canSelectManagerOutlet(assignedOutletIds: string[], requestedOutletId: string, activeOutletIds: string[]): boolean {
  return assignedOutletIds.map(String).includes(String(requestedOutletId)) && activeOutletIds.map(String).includes(String(requestedOutletId));
}
