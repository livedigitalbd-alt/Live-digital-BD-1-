import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { renderProjectFrame } from '../../services/studioEngine';
import { STUDIO_TEMPLATES, type StudioTemplateDef } from '../../services/studioTemplates';
import type { StudioProject } from '../../types/studio';

interface StudioTemplatesViewProps {
  onUseTemplate: (project: StudioProject) => void;
}

function TemplateLivePreview({ template }: { template: StudioTemplateDef }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const project = useMemo(() => template.build(), [template]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const imageCache = new Map<string, HTMLImageElement>();
    let rafId = 0;
    const start = performance.now();

    const draw = (now: number) => {
      const elapsed = (now - start) % Math.max(400, project.canvas.durationMs);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const scale = Math.min(
        canvas.width / project.canvas.width,
        canvas.height / project.canvas.height
      );
      const offsetX = (canvas.width - project.canvas.width * scale) / 2;
      const offsetY = (canvas.height - project.canvas.height * scale) / 2;

      ctx.fillStyle = '#090f1d';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const cell = 12;
      ctx.fillStyle = '#111a2e';
      for (let y = 0; y < canvas.height; y += cell) {
        for (let x = 0; x < canvas.width; x += cell) {
          if (((x / cell) + (y / cell)) % 2 === 0) ctx.fillRect(x, y, cell, cell);
        }
      }

      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);
      renderProjectFrame(ctx, project, elapsed, {
        includeCheckerboard: false,
        forceTransparent: true,
        imageCache,
      });
      ctx.restore();
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [project]);

  return (
    <canvas
      ref={canvasRef}
      width={320}
      height={200}
      className="w-full h-full object-contain block"
    />
  );
}

export function StudioTemplatesView({ onUseTemplate }: StudioTemplatesViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<string>('all');

  const categories = ['all', 'Profile Frame', 'VIP Frame', 'Gift Animation', 'Entry Animation', 'Name Tag', 'Rank Badge', 'Event Effect', 'SVG Creator'];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return STUDIO_TEMPLATES.filter((t) => {
      if (filter !== 'all' && t.categoryLabel !== filter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.subtitle.toLowerCase().includes(q) ||
        t.categoryLabel.toLowerCase().includes(q)
      );
    });
  }, [query, filter]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold text-white">Starter Templates</h1>
          <p className="text-sm text-slate-400">
            Original editable templates. Open any template, customize layers, images, effects and audio, then save as your own project.
          </p>
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search templates..."
            className="w-full min-h-[40px] pl-9 pr-3 rounded-lg bg-slate-900 border border-slate-800 focus:border-sky-500 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
        </div>
      </div>

      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setFilter(cat)}
            className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              filter === cat
                ? 'bg-sky-500 text-slate-950 font-semibold'
                : 'bg-slate-900 border border-slate-800 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {cat === 'all' ? 'All Templates' : cat}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-10 text-center text-sm text-slate-400">
          No templates matched your search.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((tpl) => (
            <div
              key={tpl.id}
              className="rounded-xl bg-slate-900 border border-slate-800 overflow-hidden flex flex-col"
            >
              <div className="aspect-[16/10] w-full bg-slate-950 border-b border-slate-800 overflow-hidden">
                <TemplateLivePreview template={tpl} />
              </div>
              <div className="p-4 flex-1 flex flex-col justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-xs text-sky-400">{tpl.categoryLabel}</p>
                  <h3 className="text-sm font-semibold text-white">{tpl.title}</h3>
                  <p className="text-xs text-slate-400 leading-relaxed">{tpl.subtitle}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onUseTemplate(tpl.build())}
                  className="w-full min-h-[40px] px-4 py-2 rounded-lg bg-slate-800 hover:bg-sky-500 hover:text-slate-950 text-xs font-semibold text-slate-100 transition-colors"
                >
                  Open &amp; Customize
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
