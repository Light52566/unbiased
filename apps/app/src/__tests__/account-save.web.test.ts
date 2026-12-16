import { saveJsonFile } from '@/account/save';

describe('saving the data export on web', () => {
  it('hands the JSON to the browser as a named download', async () => {
    const blobs: Blob[] = [];
    URL.createObjectURL = jest.fn((blob: Blob) => {
      blobs.push(blob);
      return 'blob:export';
    });
    URL.revokeObjectURL = jest.fn();
    const clicked: { href: string; download: string }[] = [];
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });

    await expect(saveJsonFile('unbiased-account.json', '{"lists":[]}')).resolves.toBe(true);

    expect(clicked).toEqual([{ href: 'blob:export', download: 'unbiased-account.json' }]);
    expect(blobs[0]!.type).toBe('application/json');
    // jsdom's Blob can't be read back; its size shows the whole text went in.
    expect(blobs[0]!.size).toBe('{"lists":[]}'.length);
    expect(document.querySelector('a')).toBeNull();
  });
});
