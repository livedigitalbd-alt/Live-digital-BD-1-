import React, { useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  Edit3,
  FolderOpen,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { triggerVerifiedDownload } from '../../services/studioEngine';
import type { StudioProject } from '../../types/studio';

interface StudioProjectsViewProps {
  projects: StudioProject[];
  onOpenProject: (project: StudioProject) => void;
  onRenameProject: (projectId: string, newName: string) => void;
  onDuplicateProject: (project: StudioProject) => void;
  onDeleteProject: (projectId: string) => void;
  onImportProjectJson: (project: StudioProject) => void;
}

export function StudioProjectsView({
  projects,
  onOpenProject,
  onRenameProject,
  onDuplicateProject,
  onDeleteProject,
  onImportProjectJson,
}: StudioProjectsViewProps) {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q)
    );
  }, [projects, query]);

  const handleExportJson = async (project: StudioProject) => {
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
    const safeName = project.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60) || 'project';
    await triggerVerifiedDownload(blob, `${safeName}.ldbd.json`);
  };

  const handleImportFile = async (file: File) => {
    setImportError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as StudioProject;
      if (!parsed || !parsed.name || !parsed.canvas || !Array.isArray(parsed.layers)) {
        throw new Error('Selected file is not a valid Live Digital BD project JSON.');
      }
      onImportProjectJson({
        ...parsed,
        id: `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        updatedAt: Date.now(),
      });
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Unable to import project file.');
    }
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold text-white">My Projects</h1>
          <p className="text-sm text-slate-400">
            Saved editable projects with layers, keyframes, effects and audio timeline references.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:w-56">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects..."
              className="w-full min-h-[40px] pl-9 pr-3 rounded-lg bg-slate-900 border border-slate-800 focus:border-sky-500 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleImportFile(f);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[40px] px-3.5 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Upload className="w-4 h-4" />
            <span>Import JSON</span>
          </button>
        </div>
      </div>

      {importError && (
        <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-900 text-xs text-rose-200">
          {importError}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/50 p-10 text-center space-y-2">
          <FolderOpen className="w-7 h-7 text-slate-600 mx-auto" />
          <p className="text-sm text-slate-400">
            {projects.length === 0
              ? 'No saved projects yet. Save a project in the editor to reopen it anytime.'
              : 'No projects matched your search.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((project) => (
            <div
              key={project.id}
              className="rounded-xl bg-slate-900 border border-slate-800 overflow-hidden flex flex-col"
            >
              <button
                type="button"
                onClick={() => onOpenProject(project)}
                className="aspect-[16/10] w-full bg-slate-950 border-b border-slate-800 flex items-center justify-center overflow-hidden"
              >
                {project.thumbnailDataUrl ? (
                  <img
                    src={project.thumbnailDataUrl}
                    alt={project.name}
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <FolderOpen className="w-8 h-8 text-slate-700" />
                )}
              </button>

              <div className="p-4 flex-1 flex flex-col justify-between gap-4">
                <div className="space-y-1.5">
                  {editingId === project.id ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (draftName.trim()) onRenameProject(project.id, draftName.trim());
                        setEditingId(null);
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        autoFocus
                        value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                        onBlur={() => {
                          if (draftName.trim()) onRenameProject(project.id, draftName.trim());
                          setEditingId(null);
                        }}
                        className="flex-1 min-h-[34px] px-2.5 rounded-md bg-slate-950 border border-sky-500 text-sm text-white focus:outline-none"
                      />
                    </form>
                  ) : (
                    <h3 className="text-sm font-semibold text-white truncate">{project.name}</h3>
                  )}

                  <p className="text-xs text-slate-400 tabular-nums">
                    {project.category} · {project.canvas.width}×{project.canvas.height} ·{' '}
                    {project.layers.length} layers · {project.audioTracks.length} audio
                  </p>
                  <p className="text-xs text-slate-500">
                    Updated {new Date(project.updatedAt).toLocaleString()}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 pt-1 border-t border-slate-800">
                  <button
                    type="button"
                    onClick={() => onOpenProject(project)}
                    className="flex-1 min-h-[36px] px-3 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-xs font-semibold text-slate-950 transition-colors"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    title="Rename"
                    aria-label="Rename project"
                    onClick={() => {
                      setEditingId(project.id);
                      setDraftName(project.name);
                    }}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Duplicate"
                    aria-label="Duplicate project"
                    onClick={() => onDuplicateProject(project)}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Download project backup JSON"
                    aria-label="Download project JSON"
                    onClick={() => void handleExportJson(project)}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Delete"
                    aria-label="Delete project"
                    onClick={() => onDeleteProject(project.id)}
                    className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg bg-slate-800 hover:bg-rose-950 text-slate-300 hover:text-rose-300"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
