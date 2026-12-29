const currencies = new Set(Intl.supportedValuesOf('currency'));

export function currencyPlaces(currency: unknown) {
  if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency) ||
      !currencies.has(currency.toUpperCase())) return undefined;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
}

// Split the integer as text to keep even the last safe minor unit exact.
export function decimalAmount(amount: number, places: number) {
  if (!places) return String(amount);
  const digits = String(Math.abs(amount)).padStart(places + 1, '0');
  return (amount < 0 ? '-' : '') + digits.slice(0, -places) + '.' + digits.slice(-places);
}

const ledgerMaximum = 10_000_000_000;

export function validApprovalAmount(amount: number) {
  return Number.isSafeInteger(amount) && amount >= 0 && amount <= ledgerMaximum;
}

export function amountRange(currency: unknown) {
  const places = currencyPlaces(currency);
  return 'Enter an amount from 0 to ' + (places === undefined
    ? ledgerMaximum.toLocaleString('en-US') + ' minor units'
    : Number(decimalAmount(ledgerMaximum, places)).toLocaleString('en-US', { minimumFractionDigits: places }) + ' ' + currency) + '.';
}

export function minorUnits(text: string, places: number) {
  if (!/^-?\d+(\.\d*)?$/.test(text)) return undefined;
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > places || (!places && text.includes('.'))) return undefined;
  const amount = Number(whole + fraction.padEnd(places, '0'));
  return validApprovalAmount(amount) ? amount : undefined;
}
