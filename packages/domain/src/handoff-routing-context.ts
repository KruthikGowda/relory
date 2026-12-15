export function handoffRoutingContext(ref: unknown, pending: boolean) {
  if (typeof ref !== 'string' || !/^[0-9a-f]{64}$/.test(ref)) return;
  const routing = `Relory chat routing: use session_ref "${ref}" with handoff_inbox, handoff_focus, and send_to_teammate. Keep internal references out of replies. Shared workstreams are independent of repository names.`;
  return pending
    ? routing +
        ' This chat has an unread handoff. Read its scoped inbox, give the user a brief heads-up, and offer to pick it up. Wait for the user before acting on it.'
    : routing;
}
