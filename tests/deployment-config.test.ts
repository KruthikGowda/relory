import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';

type SecretMount = { type?: string; source?: string; target?: string; read_only?: boolean };
type Service = {
  image?: string;
  user?: string;
  read_only?: boolean;
  ports?: unknown[];
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  ulimits?: { core?: { soft?: number; hard?: number } };
  environment?: Record<string, string>;
  command?: string[];
  volumes?: SecretMount[];
  networks?: string[] | Record<string, { ipv4_address?: string }>;
  healthcheck?: { test?: string[]; interval?: string; timeout?: string; retries?: number };
};
type Compose = {
  services: Record<string, Service>;
  networks: Record<string, { external?: boolean }>;
};

function loadCompose(path: string): Compose {
  const document = YAML.parseDocument(readFileSync(join(process.cwd(), path), 'utf8'));
  expect(document.errors).toEqual([]);
  return document.toJSON() as Compose;
}

function expectHardenedService(service: Service) {
  expect(service.user).toBe('1000:1000');
  expect(service.read_only).toBe(true);
  expect(service.ports).toBeUndefined();
  expect(service.cap_drop).toContain('ALL');
  expect(service.security_opt).toContain('no-new-privileges:true');
  expect(service.ulimits?.core).toEqual({ soft: 0, hard: 0 });
  expect(service.networks).toContain('context-private');
  expect(service.volumes).toContainEqual(
    expect.objectContaining({ type: 'bind', target: '/run/context-secrets', read_only: true }),
  );
}

describe('production Compose security boundary', () => {
  it('keeps the API private, non-root, read-only, and readiness-checked', () => {
    const api = loadCompose('deploy/api.compose.yaml');
    const service = api.services.api!;
    expectHardenedService(service);
    expect(api.networks['context-private']?.external).toBe(true);
    expect(api.networks['context-edge']?.external).toBe(true);
    expect(service.networks).toEqual(['context-private', 'context-edge']);
    expect(service.environment).toMatchObject({
      NODE_ENV: 'production',
      DATABASE_URL_FILE: '/run/context-secrets/database-url',
      RATE_LIMIT_HMAC_KEY_FILE: '/run/context-secrets/rate-limit-hmac-key',
      TRUSTED_PROXY_ADDRESSES:
        '${TRUSTED_PROXY_ADDRESSES:?Set the exact reverse-proxy IP or CIDRs}',
      DB_CA_FILE: '/run/context-secrets/database-ca.pem',
      DB_TLS: 'true',
    });
    expect(service.environment?.DATABASE_URL).toBeUndefined();
    expect(service.healthcheck?.interval).toBe('15s');
    expect(service.healthcheck?.test?.join(' ')).toContain('/health/ready');
    expect(service.healthcheck?.test?.join(' ')).toContain('process.env.PUBLIC_URL');
  });

  it('only mounts the source encryption key when GitLab integration is enabled', () => {
    const sourceApi = loadCompose('deploy/api.sources.compose.yaml');
    expect(sourceApi.services.api?.environment).toEqual({
      SOURCE_SECRET_ENCRYPTION_KEY_FILE: '/run/context-secrets/source-encryption-key',
    });
    expect(
      loadCompose('deploy/api.compose.yaml').services.api?.environment?.[
        'SOURCE_SECRET_ENCRYPTION_KEY_FILE'
      ],
    ).toBeUndefined();
  });

  it('keeps each GitLab worker project-bound and off public ports', () => {
    const worker = loadCompose('deploy/worker.compose.yaml');
    const service = worker.services['context-worker']!;
    expectHardenedService(service);
    expect(service.networks).toEqual(['context-private']);
    expect(worker.networks['context-private']?.external).toBe(true);
    expect(service.environment).toMatchObject({
      NODE_ENV: 'production',
      WORKER_DATABASE_URL_FILE: '/run/context-secrets/worker-database-url',
      WORKER_CONTEXT_CREDENTIAL_FILE: '/run/context-secrets/context-worker.json',
      PROVIDER_CREDENTIAL_KEY_FILE: '/run/context-secrets/provider-encryption-key',
      DB_CA_FILE: '/run/context-secrets/database-ca.pem',
      WORKER_CONCURRENCY: '1',
    });
    expect(service.environment?.WORKER_DATABASE_URL).toBeUndefined();
  });

  it('runs database migrations as an isolated one-shot owner job', () => {
    const migrator = loadCompose('deploy/migrate.compose.yaml');
    const service = migrator.services['context-migrate']!;
    expect(service.user).toBe('1000:1000');
    expect(service.read_only).toBe(true);
    expect(service.ports).toBeUndefined();
    expect(service.cap_drop).toContain('ALL');
    expect(service.security_opt).toContain('no-new-privileges:true');
    expect(service.ulimits?.core).toEqual({ soft: 0, hard: 0 });
    expect(service.networks).toEqual(['context-private']);
    expect(service.command).toEqual(['node', 'dist-migrator/scripts/migrate.js']);
    expect(service.environment).toMatchObject({
      NODE_ENV: 'production',
      MIGRATION_DATABASE_URL_FILE: '/run/context-migration-secrets/database-url',
      DB_TLS: 'true',
      DB_CA_FILE: '/run/context-migration-secrets/database-ca.pem',
    });
    expect(service.environment?.MIGRATION_DATABASE_URL).toBeUndefined();
    expect(service.volumes).toContainEqual(
      expect.objectContaining({
        type: 'bind',
        target: '/run/context-migration-secrets',
        read_only: true,
      }),
    );
  });

  it('keeps the HTTPS ingress pinned, non-root, capability-limited, and on the edge network only', () => {
    const edge = loadCompose('deploy/edge.compose.yaml');
    const ingress = edge.services.ingress!;
    expect(ingress.image).toMatch(
      /^docker\.io\/library\/caddy:2\.11\.9-alpine@sha256:[a-f0-9]{64}$/,
    );
    expect(ingress.user).toBe('1000:1000');
    expect(ingress.read_only).toBe(true);
    expect(ingress.networks).toEqual({
      'context-edge': {
        ipv4_address: '${CADDY_EDGE_IP:?Set a stable Caddy IP within the edge subnet}',
      },
    });
    expect(ingress.cap_drop).toContain('ALL');
    expect(ingress.cap_add).toEqual(['NET_BIND_SERVICE']);
    expect(ingress.security_opt).toContain('no-new-privileges:true');
    expect(ingress.ulimits?.core).toEqual({ soft: 0, hard: 0 });
    expect(ingress.ports).toEqual([
      {
        target: 80,
        published: '80',
        host_ip: '${EDGE_BIND_ADDRESS:?Set the exact host interface address for ingress}',
        protocol: 'tcp',
      },
      {
        target: 443,
        published: '443',
        host_ip: '${EDGE_BIND_ADDRESS:?Set the exact host interface address for ingress}',
        protocol: 'tcp',
      },
      {
        target: 443,
        published: '443',
        host_ip: '${EDGE_BIND_ADDRESS:?Set the exact host interface address for ingress}',
        protocol: 'udp',
      },
    ]);
    expect(edge.networks['context-edge']?.external).toBe(true);
  });

  it('keeps the Caddy ingress host-pinned, body-bounded, and free of access logging', () => {
    const caddy = readFileSync(join(process.cwd(), 'deploy/Caddyfile.example'), 'utf8');
    expect(caddy).toContain('Requires Caddy v2.10+');
    expect(caddy).toContain('reserved example host');
    expect(caddy).toContain('certificate trusted by every harness client');
    expect(caddy).toMatch(/@gitlab_webhooks path \/integrations\/gitlab\/\*/);
    const bodyLimits = [...caddy.matchAll(/^\s*max_size (\d+)KiB$/gm)].map(
      (match) => Number(match[1]) * 1024,
    );
    expect(bodyLimits).toEqual([128 * 1024, 64 * 1024, 32 * 1024]);
    expect(caddy.match(/header_up Host context\.internal\.example/g)).toHaveLength(3);
    expect(caddy).not.toMatch(/^\s*log(?:\s|\{|$)/m);
    expect(caddy).not.toContain('log_append');
  });
});
