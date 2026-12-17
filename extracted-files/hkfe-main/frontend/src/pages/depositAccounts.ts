import QRCode from 'qrcode';

export const DEPOSIT_ACCOUNTS = [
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
] as const;

export type DepositAsset = (typeof DEPOSIT_ACCOUNTS)[number]['asset'];
export type DepositAccount = (typeof DEPOSIT_ACCOUNTS)[number];

export function getDepositAccounts(asset: DepositAsset) {
  return DEPOSIT_ACCOUNTS.filter((account) => account.asset === asset);
}

export function findDepositAccount(asset: DepositAsset, network: string) {
  return DEPOSIT_ACCOUNTS.find((account) => account.asset === asset && account.network === network);
}

export function createDepositQrCode(address: string) {
  return QRCode.toDataURL(address, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 200,
    color: { dark: '#07090e', light: '#ffffff' },
  });
}

export async function copyDepositAddress(
  address: string,
  clipboard?: Pick<Clipboard, 'writeText'>
) {
  try {
    const clipboardWriter = clipboard ?? (typeof navigator !== 'undefined' ? navigator.clipboard : undefined);
    if (!clipboardWriter?.writeText) return false;
    await clipboardWriter.writeText(address);
    return true;
  } catch {
    return false;
  }
}
