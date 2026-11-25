// shortcut: local stand-in for the unpublished kit's Hero, so fixture builds render; replace when lp-kit is published.
import { createElement as h } from 'react';

export function Hero({ headline, ctaLabel }) {
  return h(
    'section',
    {
      style: {
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        textAlign: 'center',
        padding: '4rem 1.5rem',
        fontFamily: 'Georgia, serif',
        background: 'linear-gradient(160deg, #fff4e0, #f6d9a8)',
        color: '#3b2412',
      },
    },
    h(
      'div',
      { style: { maxWidth: '40rem' } },
      h(
        'h1',
        { style: { fontSize: 'clamp(2rem, 6vw, 3.5rem)', lineHeight: 1.1, margin: 0 } },
        headline,
      ),
      ctaLabel &&
        h(
          'a',
          {
            href: '#',
            style: {
              display: 'inline-block',
              marginTop: '2rem',
              padding: '0.9rem 1.8rem',
              borderRadius: '999px',
              background: '#b5541c',
              color: '#fff',
              textDecoration: 'none',
              fontFamily: 'system-ui, sans-serif',
              fontWeight: 600,
            },
          },
          ctaLabel,
        ),
    ),
  );
}
