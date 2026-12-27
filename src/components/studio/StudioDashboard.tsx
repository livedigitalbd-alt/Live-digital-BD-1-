import React from 'react';
import {
  Award,
  Download,
  FileAudio,
  FileCode2,
  Film,
  FolderOpen,
  Frame,
  Gift,
  Image as ImageIcon,
  LogIn,
  Music,
  Plus,
  Sparkles,
} from 'lucide-react';
import type { StudioCategory, StudioProject, StudioSection } from '../../types/studio';

interface StudioDashboardProps {
  projects: StudioProject[];
  onStartCategory: (category: StudioCategory) => void;
  onOpenSection: (section: StudioSection) => void;
  onOpenProject: (project: StudioProject) => void;
}

const STUDIO_CATEGORIES: Array<{
  id: StudioCategory;
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  {
    id: 'svg',
    title: 'SVG Creator',
    description: 'Editable vector shapes, text and animated scalable SVG exports.',
    icon: FileCode2,
  },
  {
    id: 'png',
    title: 'PNG Creator',
    description: 'Crisp lossless transparent PNG graphics and layered composites.',
    icon: ImageIcon,
  },
  {
    id: 'gif',
    title: 'GIF Animator',
    description: 'Keyframe timeline animation exported as transparent animated GIF.',
    icon: Film,
  },
  {
    id: 'profile-frame',
    title: 'Profile Frame Creator',
    description: 'Circular avatar rings, VIP borders and layered shimmer effects.',
    icon: Frame,
  },
  {
    id: 'gift',
    title: 'Gift Animation Creator',
    description: 'Interactive gift animations with particles, bounce and sound sync.',
    icon: Gift,
  },
  {
    id: 'entry',
    title: 'Entry Animation Creator',
    description: 'Wide arrival banners with motion paths, flame or electric trails.',
    icon: LogIn,
  },
  {
    id: 'badge',
    title: 'Name Tag & Badge Creator',
    description: 'Editable rank shields, VIP plates and host name tag badges.',
    icon: Award,
  },
  {
    id: 'effect',
    title: 'Effect Creator',
    description: 'Combine fire, lightning, glow, sparkles, rays, smoke and bursts.',
    icon: Sparkles,
  },
  {
    id: 'sound',
    title: 'Sound Studio',
    description: 'Multi-track audio mixer with waveform, trim, fade and delay.',
    icon: Music,
  },
  {
    id: 'extractor',
    title: 'Video-to-Audio Extractor',
    description: 'Pull original audio from MP4/WebM videos without keeping visuals.',
    icon: FileAudio,
  },
  {
    id: 'projects',
    title: 'My Projects',
    description: 'Reopen, rename, duplicate, search or back up editable projects.',
    icon: FolderOpen,
  },
  {
    id: 'export',
    title: 'Export Center',
    description: 'Export SVG, PNG, WebP, GIF, APNG, alpha WebM, MP4, WAV or MP3.',
    icon: Download,
  },
];

export function StudioDashboard({
  projects,
  onStartCategory,
  onOpenSection,
  onOpenProject,
}: StudioDashboardProps) {
  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-6xl mx-auto space-y-8">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-800 pb-6">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Animation Studio
          </h1>
          <p className="text-sm text-slate-400">
            Start from a clean blank transparent canvas in any custom size (16–4096 px), import multiple parts directly from your gallery, remove backgrounds, smooth edges, and animate with AI.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => onOpenSection('templates')}
            className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-sm font-medium text-slate-200 transition-colors whitespace-nowrap"
          >
            Browse Templates
          </button>
          <button
            type="button"
            onClick={() => onStartCategory('profile-frame')}
            className="min-h-[42px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-sm font-semibold text-slate-950 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>New Blank Canvas</span>
          </button>
        </div>
      </div>

      {/* Category Grid */}
      <section className="space-y-4">
        <h2 className="text-sm font-semibold text-slate-200">Creation Tools</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
          {STUDIO_CATEGORIES.map((cat) => {
            const Icon = cat.icon;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => onStartCategory(cat.id)}
                className="group text-left p-4 rounded-xl bg-slate-900 hover:bg-slate-800/90 border border-slate-800 hover:border-slate-700 transition-colors flex flex-col gap-3 min-h-[124px]"
              >
                <div className="w-9 h-9 rounded-lg bg-slate-800 group-hover:bg-slate-700 flex items-center justify-center text-sky-400 transition-colors">
                  <Icon className="w-4.5 h-4.5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-100">{cat.title}</h3>
                  <p className="text-xs text-slate-400 leading-relaxed">{cat.description}</p>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Recent Projects */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-200">Recent Projects</h2>
          {projects.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenSection('projects')}
              className="text-xs font-medium text-sky-400 hover:text-sky-300 transition-colors"
            >
              View all ({projects.length})
            </button>
          )}
        </div>

        {projects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/50 p-8 text-center space-y-3">
            <p className="text-sm text-slate-400">
              No saved projects yet. Start with a blank transparent canvas or import parts straight from your gallery.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => onStartCategory('profile-frame')}
                className="min-h-[40px] px-4 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-xs font-semibold text-slate-950 transition-colors"
              >
                Create Blank Canvas
              </button>
              <button
                type="button"
                onClick={() => onOpenSection('templates')}
                className="min-h-[40px] px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition-colors"
              >
                Optional Templates
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {projects.slice(0, 4).map((project) => (
              <button
                key={project.id}
                type="button"
                onClick={() => onOpenProject(project)}
                className="text-left rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 overflow-hidden transition-colors flex flex-col"
              >
                <div className="aspect-[4/3] w-full bg-slate-950 flex items-center justify-center overflow-hidden border-b border-slate-800">
                  {project.thumbnailDataUrl ? (
                    <img
                      src={project.thumbnailDataUrl}
                      alt={project.name}
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <Frame className="w-7 h-7 text-slate-600" />
                  )}
                </div>
                <div className="p-3 space-y-1">
                  <p className="text-sm font-medium text-slate-100 truncate">{project.name}</p>
                  <p className="text-xs text-slate-400 tabular-nums">
                    {project.canvas.width}×{project.canvas.height} · {project.layers.length} layers
                  </p>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
