/**
 * The rail Host status bar owns Settings whenever it is visible. The Header
 * carries the fallback only when the rail is collapsed or hidden on phones.
 */
export function showHeaderSettings({
  compactHeader,
  drawerOpen,
  railCollapsed,
}: {
  compactHeader: boolean;
  drawerOpen: boolean;
  railCollapsed: boolean;
}): boolean {
  return compactHeader ? !drawerOpen : railCollapsed;
}
