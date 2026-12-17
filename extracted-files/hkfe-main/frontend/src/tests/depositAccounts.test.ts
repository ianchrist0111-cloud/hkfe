import { describe, expect, it } from 'vitest';
import {
  copyDepositAddress,
  createDepositQrCode,
  DEPOSIT_ACCOUNTS,
  findDepositAccount,
  getDepositAccounts,
} from '../pages/depositAccounts';

describe('deposit accounts', () => {
  it('contains the four supplied account configurations exactly', () => {
    expect(DEPOSIT_ACCOUNTS).toEqual([
      {
        asset: 'USDT',
        network: 'Tron (TRC20)',
        minimum: '1',
        address: 'TX7yvLrsbkEfpHZsAwoHQcKgELL9Czgobi',
      },
      {
        asset: 'USDT',
        network: 'Ethereum (ERC20)',
        minimum: '0.01',
        address: '0xbd6de491c898ac3118193dc306bb5115ddcff4e7',
      },
      {
        asset: 'USDC',
        network: 'Polygon',
        minimum: '0.01',
        address: '0xbd6de491c898ac3118193dc306bb5115ddcff4e7',
      },
      {
        asset: 'BTC',
        network: 'Bitcoin',
        minimum: '0.00003',
        address: 'bc1qemaqjdrdk5k035xsxnlm2035s52826v2x3smk26z80w9wg5t609qvht628',
      },
    ]);
  });

  it('returns only the selected asset networks and exact account', () => {
    expect(getDepositAccounts('USDT').map(({ network }) => network)).toEqual([
      'Tron (TRC20)',
      'Ethereum (ERC20)',
    ]);
    expect(findDepositAccount('USDC', 'Polygon')?.address)
      .toBe('0xbd6de491c898ac3118193dc306bb5115ddcff4e7');
    expect(findDepositAccount('BTC', 'Bitcoin')?.minimum).toBe('0.00003');
  });

  it('generates QR images from the complete selected address', async () => {
    const addresses = DEPOSIT_ACCOUNTS.map(({ address }) => address);
    const qrImages = await Promise.all(addresses.map(createDepositQrCode));

    expect(qrImages.every((image) => image.startsWith('data:image/png;base64,'))).toBe(true);
    expect(qrImages[0]).not.toBe(qrImages[1]);
    expect(qrImages[1]).toBe(qrImages[2]);
    expect(qrImages[3]).not.toBe(qrImages[1]);
  });

  it('copies the complete selected address and reports clipboard failures', async () => {
    const address = DEPOSIT_ACCOUNTS[3].address;
    const copiedValues: string[] = [];
    const clipboard = {
      writeText: async (value: string) => {
        copiedValues.push(value);
      },
    };

    expect(await copyDepositAddress(address, clipboard)).toBe(true);
    expect(copiedValues).toEqual([address]);

    const failingClipboard = {
      writeText: async () => {
        throw new Error('Clipboard unavailable');
      },
    };
    expect(await copyDepositAddress(address, failingClipboard)).toBe(false);
  });
});
