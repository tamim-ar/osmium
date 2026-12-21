import { describe, expect, it } from 'vitest';
import { bytesToHex, hashText, hashTextHex, hmacText, md5 } from '../src';

describe('md5', () => {
  it('matches RFC 1321 test vectors', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).toBe('9e107d9d372bb6826bd81d3542a419d6');
  });

  it('handles padding-block boundaries and long inputs', () => {
    expect(md5('a'.repeat(55))).toBe('ef1772b6dff9a122358552954ad0df65');
    expect(md5('a'.repeat(56))).toBe('3b0c8ac703f828b04c6c197006d17218');
    expect(md5('a'.repeat(63))).toBe('b06521f39153d618550606be297466d5');
    expect(md5('a'.repeat(64))).toBe('014842d480b571495a4a0363793f7367');
    expect(md5('a'.repeat(65))).toBe('c743a45e0d2e6a95cb859adae0248435');
    expect(md5('a'.repeat(1000))).toBe('cabe45dcc9ae5b66ba86600cca6b8ba8');
  });

  it('UTF-8 encodes strings and accepts raw bytes', () => {
    expect(md5('héllo')).toBe('be50e8478cf24ff3595bc7307fb91b50');
    expect(md5(new TextEncoder().encode('héllo'))).toBe('be50e8478cf24ff3595bc7307fb91b50');
    expect(md5(new TextEncoder().encode('abc'))).toBe(md5('abc'));
    expect(md5(new Uint8Array([]))).toBe('d41d8cd98f00b204e9800998ecf8427e');
  });
});

describe('bytesToHex', () => {
  it('formats bytes as lowercase hex', () => {
    expect(bytesToHex(new Uint8Array([0, 15, 255, 128]))).toBe('000fff80');
    expect(bytesToHex(new Uint8Array([]))).toBe('');
  });
});

describe('hashText', () => {
  it('computes SHA-1, SHA-256, SHA-384 and SHA-512 hex digests', async () => {
    expect(await hashText('SHA-256', 'abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(await hashText('SHA-256', '')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(await hashText('SHA-1', 'abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(await hashText('SHA-1', 'hello')).toBe('aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
    expect(await hashText('SHA-384', 'abc')).toBe(
      'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7',
    );
    expect(await hashText('SHA-384', 'hello')).toBe(
      '59e1748777448c69de6b800d7a33bbfb9ff1b463e44354c3553bcdb9c666fa90125a3c79f90397bdf5f6a13de828684f',
    );
    expect(await hashText('SHA-512', 'abc')).toBe(
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    );
    expect(await hashText('SHA-512', 'hello')).toBe(
      '9b71d224bd62f3785d96d46ad3ea3d73319bfbc2890caadae2dff72519673ca72323c3d99ba5c11d7c7acc6e14b8c5da0c4663475c2e5c3adef46f73bcdec043',
    );
  });

  it('supports base64 output and the hex convenience helper', async () => {
    expect(await hashText('SHA-256', 'abc', 'base64')).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
    expect(await hashTextHex('SHA-256', 'abc')).toBe(await hashText('SHA-256', 'abc', 'hex'));
    expect(await hashText('SHA-256', 'abc', 'hex')).toBe(await hashTextHex('SHA-256', 'abc'));
  });

  it('UTF-8 encodes strings and produces identical results for raw bytes', async () => {
    const expected = '3c48591d8d098a4538f5e013dfcf406e948eac4d3277b10bf614e295d6068179';
    expect(await hashText('SHA-256', 'héllo')).toBe(expected);
    expect(await hashText('SHA-256', new TextEncoder().encode('héllo'))).toBe(expected);
  });

  it('rejects unsupported algorithms and encodings', async () => {
    await expect(hashText('MD5' as unknown as 'SHA-256', 'abc')).rejects.toThrow(/use the synchronous md5\(\)/);
    await expect(hashText('SHA-999' as unknown as 'SHA-256', 'abc')).rejects.toThrow(/Unsupported hash algorithm/);
    await expect(hashText('SHA-256', 'abc', 'binary' as unknown as 'hex')).rejects.toThrow(/Unsupported output encoding/);
  });
});

describe('hmacText', () => {
  // RFC 4231 test case 1: key = 20 bytes of 0x0b, data = "Hi There".
  const rfcKey = '\x0b'.repeat(20);

  it('matches RFC 4231 HMAC test vectors', async () => {
    expect(await hmacText('SHA-256', rfcKey, 'Hi There')).toBe(
      'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    );
    expect(await hmacText('SHA-384', rfcKey, 'Hi There')).toBe(
      'afd03944d84895626b0825f4ab46907f15f9dadbe4101ec682aa034c7cebc59cfaea9ea9076ede7f4af152e8b2fa9cb6',
    );
    expect(await hmacText('SHA-512', rfcKey, 'Hi There')).toBe(
      '87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cdedaa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854',
    );
  });

  it('supports hex and base64 output and raw byte keys', async () => {
    const message = 'The quick brown fox jumps over the lazy dog';
    expect(await hmacText('SHA-256', 'key', message)).toBe(
      'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
    );
    expect(await hmacText('SHA-256', 'key', message, 'base64')).toBe('97yD9DBThCSxMpjmqm+xQ+9NWaFJRhdZl0edvC0aPNg=');
    expect(await hmacText('SHA-256', new TextEncoder().encode('key'), new TextEncoder().encode(message))).toBe(
      'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
    );
  });

  it('rejects unsupported algorithms and encodings', async () => {
    await expect(hmacText('SHA-1' as unknown as 'SHA-256', 'k', 'm')).rejects.toThrow(/Unsupported HMAC algorithm/);
    await expect(hmacText('SHA-256', 'k', 'm', 'raw' as unknown as 'hex')).rejects.toThrow(/Unsupported output encoding/);
  });
});
