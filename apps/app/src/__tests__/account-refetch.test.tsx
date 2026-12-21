import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { useRefetchOnAccountChange } from '@/account/useRefetchOnAccountChange';
import { readerApi } from '@/api/reader';
import { fakeAuth } from '@/test-utils/fakeAuth';

function Feed({ load }: { load: () => Promise<string> }) {
  useRefetchOnAccountChange();
  const { data } = useQuery({ queryKey: ['feed'], queryFn: load, staleTime: Infinity });
  return <Text>{data}</Text>;
}

describe('plans and the feed', () => {
  it('loads the feed again after sign-in and sign-out, not on launch', async () => {
    let n = 0;
    const load = jest.fn(async () => `load ${++n}`);
    const client = new QueryClient();
    await render(
      <QueryClientProvider client={client}>
        <Feed load={load} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('load 1')).toBeTruthy();
    await act(async () => fakeAuth.signIn('ayse@example.org'));
    expect(await screen.findByText('load 2')).toBeTruthy();
    await act(async () => void (await fakeAuth.signOut()));
    expect(await screen.findByText('load 3')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(3);
    client.clear();
  });

  it('sends the session and the install id with feed requests on phones', async () => {
    const fetchMock = jest.fn(
      async (_url: string, _init?: RequestInit) =>
        ({
          ok: true,
          status: 200,
          json: async () => ({ items: [], nextCursor: null }),
        }) as Response,
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    fakeAuth.signIn('ayse@example.org');
    await readerApi.getFeed();
    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect(headers.get('cookie')).toContain('session_token');
    expect([...headers.keys()].some((name) => name.includes('client'))).toBe(true);
  });
});
