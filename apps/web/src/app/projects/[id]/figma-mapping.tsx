'use client';

import { useState } from 'react';
import { ArrowRight, Frame, ImageOff, Wrench } from 'lucide-react';
import type { FigmaImportView } from '@/lib/figma-imports';
import { cn } from '@/lib/utils';
import { customNote, mappingRows, thumbnailUrl } from './figma-import';

/**
 * The frame thumbnail and the per-section mapping of a Figma import (D29). Figma layer names come from the client's
 * file: they are rendered as React text only, never as HTML.
 */
export function FigmaMappingReview({
  projectId,
  figmaImport,
}: {
  projectId: string;
  figmaImport: FigmaImportView;
}) {
  const rows = mappingRows(figmaImport.mapping);
  const note = customNote(rows, figmaImport.customRunId);
  const thumb = thumbnailUrl(projectId, figmaImport.renderAssetId);
  const [thumbFailed, setThumbFailed] = useState(false);

  return (
    <section aria-labelledby="figma-mapping" className="flex flex-col gap-2">
      <h3
        id="figma-mapping"
        className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium"
      >
        <Frame className="size-3.5" aria-hidden />
        From Figma ({rows.length} {rows.length === 1 ? 'section' : 'sections'})
      </h3>
      {thumb && !thumbFailed ? (
        // A plain img: next/image would fetch this authenticated route from the server, without the session.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={thumb}
          alt="The imported Figma frame"
          loading="lazy"
          onError={() => setThumbFailed(true)}
          className="bg-muted max-h-72 w-full rounded-xl border object-cover object-top shadow-xs"
        />
      ) : (
        <p className="bg-muted/60 text-muted-foreground flex items-center gap-2 rounded-xl p-3 text-xs">
          <ImageOff className="size-4" aria-hidden />
          No preview of the frame is available.
        </p>
      )}
      <ol className="flex flex-col gap-1.5">
        {rows.map((r) => (
          <li
            key={r.key}
            className="bg-card flex items-center gap-2 rounded-xl border p-2.5 shadow-xs"
          >
            <span className="bg-muted flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums">
              {r.n}
            </span>
            <span className="min-w-0 flex-1 truncate" title={r.name}>
              {r.name}
            </span>
            <ArrowRight className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
            <span className="sr-only">becomes</span>
            <span
              className={cn(
                'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
                r.custom ? 'bg-warning/15 text-foreground' : 'bg-muted font-mono',
              )}
            >
              {r.target}
            </span>
          </li>
        ))}
      </ol>
      {note && (
        <p
          role="status"
          className={cn(
            'flex items-start gap-2 rounded-xl p-3 text-xs',
            note.tone === 'started' ? 'bg-muted/60' : 'bg-warning/15 border-warning/40 border',
          )}
        >
          <Wrench className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {note.text}
        </p>
      )}
    </section>
  );
}
