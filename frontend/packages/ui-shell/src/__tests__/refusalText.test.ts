import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, refusalText } from '../api/client';

/** The controller answers every request with `response`, or does not answer when it throws. */
function controller(response: () => Response) {
  vi.stubGlobal('fetch', vi.fn(async () => response()));
}

async function refusalOf(request: Promise<unknown>): Promise<ApiError> {
  try {
    await request;
  } catch (cause) {
    if (cause instanceof ApiError) return cause;
    throw cause;
  }
  throw new Error('the request was not refused');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what a person is told of a failed request', () => {
  it("is the controller's own words, while the message keeps the status line for the log", async () => {
    controller(() => Response.json({ error: 'unknown user or wrong password' }, { status: 401, statusText: 'Unauthorized' }));
    const refused = await refusalOf(api.signIn('erin', 'wrong'));
    expect(refused.status).toBe(401);
    expect(refused.reason).toBe('unknown user or wrong password');
    expect(refused.message).toBe('401 Unauthorized: unknown user or wrong password');
    expect(refusalText(refused)).toBe('unknown user or wrong password');
  });

  it('is the same for a request whose success has no body', async () => {
    controller(() => Response.json({ error: 'the current password is wrong' }, { status: 401, statusText: 'Unauthorized' }));
    const refused = await refusalOf(api.changePassword('old', 'a new long password'));
    expect(refusalText(refused)).toBe('the current password is wrong');
  });

  it('is the status line when the controller gave no words, as a proxy page does', async () => {
    controller(() => new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
    const refused = await refusalOf(api.signIn('erin', 'right password'));
    expect(refused.reason).toBeNull();
    expect(refusalText(refused)).toBe('502 Bad Gateway');
  });

  it('says that nothing answered when nothing did', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    const refused = await refusalOf(api.signIn('erin', 'right password'));
    expect(refused.status).toBeNull();
    expect(refusalText(refused)).toBe('The controller did not answer (Failed to fetch)');
  });

  it('is the message of any other error, and the text of anything else thrown', () => {
    expect(refusalText(new Error('the file could not be read'))).toBe('the file could not be read');
    expect(refusalText('stopped')).toBe('stopped');
  });
});
