import { describe, expect, it } from 'vitest';
import {
  extractKnowledgeGraphIdentifiers,
  linkAuthorizedRecords,
  rankKnowledgeGraphConnections,
  type KnowledgeGraphRecord,
} from '../packages/application/src/knowledge-graph.js';

const record = (
  id: string,
  version: number,
  input: Partial<KnowledgeGraphRecord>,
): KnowledgeGraphRecord => ({
  id,
  version,
  ...input,
});

describe('authorized knowledge graph matching', () => {
  it('extracts bounded path, ticket, component and API anchors without returning content', () => {
    const identifiers = extractKnowledgeGraphIdentifiers({
      query: 'SAMPLE-642 RefundPanelComponent and createRefundApi',
      paths: ['src/refunds/create.ts'],
      content: 'private text must not be copied into graph metadata',
      declared_reference: { repository_ref: 'example/portal' },
    });
    expect(identifiers.paths).toContain('src/refunds/create.ts');
    expect(identifiers.tickets).toContain('sample-642');
    expect(identifiers.component_identifiers).toContain('refundpanelcomponent');
    expect(identifiers.api_identifiers).toContain('createrefundapi');
    expect(identifiers).not.toHaveProperty('content');
  });

  it('links API routes by HTTP method without retaining query parameters', () => {
    const graph = linkAuthorizedRecords([
      record('a', 1, { title: 'GET /v1/orders?filter=open' }),
      record('b', 1, { title: 'GET /v1/orders' }),
      record('c', 1, { title: 'POST /v1/orders' }),
    ]);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]).toMatchObject({
      source: { record_id: 'a' },
      target: { record_id: 'b' },
      reasons: ['api_identifier'],
    });
  });

  it('ranks exact paths ahead of ticket and identifier connections with versioned evidence', () => {
    const results = rankKnowledgeGraphConnections(
      'SAMPLE-642',
      [
        record('exact', 3, { title: 'Refund contract', paths: ['src/refunds/create.ts'] }),
        record('ticket', 2, { title: 'SAMPLE-642 follow-up' }),
        record('other', 1, { title: 'unrelated note' }),
      ],
      ['src/refunds/create.ts'],
    );
    expect(results.connections.map((item) => item.record.record_id)).toEqual(['exact', 'ticket']);
    expect(results.connections[0]).toMatchObject({
      rank: 'primary',
      evidence: [{ record_id: 'exact', version: 3, reason: 'exact_path' }],
    });
    expect(results.connections[1]!.evidence[0]).toMatchObject({
      record_id: 'ticket',
      version: 2,
      reason: 'ticket_match',
    });
  });

  it('traverses at most three authorized hops and reports only interior via nodes', () => {
    const graph = linkAuthorizedRecords([
      record('a', 1, { paths: ['src/a.ts'] }),
      record('b', 2, { paths: ['src/a.ts'], title: 'uses RefundApi' }),
      record('c', 4, { title: 'RefundApi SAMPLE-642' }),
      record('d', 5, { title: 'SAMPLE-642 follow-up' }),
      record('isolated', 1, { title: 'nothing related' }),
    ]);
    expect(graph.edges).toHaveLength(6);
    const twoHop = graph.edges.find(
      (edge) => edge.source.record_id === 'a' && edge.target.record_id === 'c',
    );
    const threeHop = graph.edges.find(
      (edge) => edge.source.record_id === 'a' && edge.target.record_id === 'd',
    );
    expect(twoHop).toMatchObject({
      rank: 'secondary',
      via: [{ record_id: 'b', version: 2 }],
      reasons: ['authorized_path'],
    });
    expect(threeHop).toMatchObject({
      rank: 'tertiary',
      via: [
        { record_id: 'b', version: 2 },
        { record_id: 'c', version: 4 },
      ],
    });
    expect(threeHop?.via).not.toContainEqual({ record_id: 'a', version: 1 });
    expect(graph.edges.some((edge) => edge.target.record_id === 'isolated')).toBe(false);
  });

  it('bounds broad same-identifier inventories and retains deterministic nodes', () => {
    const records = Array.from({ length: 20_000 }, (_, index) =>
      record('r-' + index, 1, { title: 'RefundApi' }),
    );
    const graph = linkAuthorizedRecords(records, { maxEdges: 5 });
    expect(graph.nodes).toHaveLength(20_000);
    expect(graph.edges).toHaveLength(5);
    expect(graph.truncated).toBe(true);
  });
});

it('handles quoted source locations and excludes path fragments from symbols', () => {
  const signals = extractKnowledgeGraphIdentifiers({
    content:
      'Read `./src/cartService/index.ts:24:8`, "src/cartService/index.ts". Check runCheckout. [QA-1234](src/cartService/index.ts:28) (`src/cartService/index.ts`): Skip ../bad/file.ts https://example.test/src/f.ts /tmp/private.ts src/secrets.md dist/index.ts src/path.ts?x node_modules/repo/main.ts src/QA-123/other.ts.',
  });
  expect(signals.paths).toEqual(['src/cartservice/index.ts', 'src/qa-123/other.ts']);
  expect(signals.identifiers).toEqual(['runcheckout', 'qa-1234']);
  expect(signals.tickets).toEqual(['qa-1234']);
});
