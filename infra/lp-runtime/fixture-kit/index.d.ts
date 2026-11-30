// Types for the stand-in Hero, so project type-checks pass (TS7016 without them).
import type { JSX } from 'react';

export interface HeroProps {
  headline: string;
  ctaLabel?: string;
}

export function Hero(props: HeroProps): JSX.Element;
