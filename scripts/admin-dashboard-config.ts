export function adminPublicOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    value !== url.origin
  )
    throw new Error('Invalid public dashboard origin');
  return url.origin;
}

export function adminDashboardBinding(value: string | undefined) {
  if (value !== undefined && !/^\d{4,5}$/.test(value))
    throw new Error('Invalid local dashboard port');
  const port = Number(value ?? 3001);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Invalid local dashboard port');
  return { host: '127.0.0.1' as const, port, origin: `http://127.0.0.1:${port}` };
}
