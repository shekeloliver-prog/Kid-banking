// Account types and payment-mode wording shared by the sign-up screen, the card screens and the shell.

export const isReal = (user) => user?.plan === 'real';

/** One line about what kind of "real" this is. `config` comes from GET /api/config. */
export function modeNote(config) {
  switch (config?.payments?.mode) {
    case 'demo':
      return 'Demo mode: the cards are pretend and no real money moves.';
    case 'test':
      return 'Test mode: no real money moves. Use the test card 4242 4242 4242 4242 with any future date and any 3-digit code.';
    case 'live':
      return 'Real cards are charged.';
    default:
      return '';
  }
}

export const brandName = (brand) => (brand ? brand[0].toUpperCase() + brand.slice(1) : 'Card');
export const cardLabel = (c) => `${brandName(c.brand)} •• ${c.last4}`;
export const cardExpiry = (c) => (c.expMonth && c.expYear ? `${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}` : '');
