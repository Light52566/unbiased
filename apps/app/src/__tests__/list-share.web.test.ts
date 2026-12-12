import { deliverLink } from '@/lists/share';

const URL_ = 'https://example.org/shared/AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';

describe('handing over a shared link on the web', () => {
  it('copies the link to the clipboard', async () => {
    const writeText = jest.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    expect(await deliverLink(URL_, 'Seçimler')).toBe('copied');
    expect(writeText).toHaveBeenCalledWith(URL_);
  });

  it('falls back to showing the link when the clipboard is refused', async () => {
    Object.assign(navigator, {
      clipboard: { writeText: jest.fn(async () => Promise.reject(new Error('denied'))) },
    });
    expect(await deliverLink(URL_, 'Seçimler')).toBe('shown');
  });
});
