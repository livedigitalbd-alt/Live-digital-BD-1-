import React, { useCallback, useEffect, useState } from 'react';
import {
  Download,
  FileAudio,
  FolderOpen,
  LayoutGrid,
  Music,
  PenTool,
  Sparkles,
} from 'lucide-react';
import {
  deleteStudioProject,
  duplicateStudioProject,
  listStudioProjects,
  saveStudioProject,
} from '../../services/studioStorage';
import { authFetch } from '../../services/privateAuth';
import { createBlankProject } from '../../services/studioTemplates';
import type {
  StudioAudioTrack,
  StudioCategory,
  StudioExportCapabilities,
  StudioProject,
  StudioSection,
} from '../../types/studio';
import { StudioCanvasEditor } from './StudioCanvasEditor';
import { StudioDashboard } from './StudioDashboard';
import { StudioExportView } from './StudioExportView';
import { StudioProjectsView } from './StudioProjectsView';
import { StudioSoundView } from './StudioSoundView';
import { StudioTemplatesView } from './StudioTemplatesView';
import { StudioVideoExtractorView } from './StudioVideoExtractorView';

interface AnimationStudioViewProps {
  onNotify?: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function AnimationStudioView({ onNotify }: AnimationStudioViewProps) {
  const [section, setSection] = useState<StudioSection>('dashboard');
  const [projects, setProjects] = useState<StudioProject[]>([]);
  const [activeProject, setActiveProject] = useState<StudioProject>(() =>
    createBlankProject('profile-frame', 'Untitled Canvas')
  );
  const [undoStack, setUndoStack] = useState<StudioProject[]>([]);
  const [redoStack, setRedoStack] = useState<StudioProject[]>([]);
  const [saving, setSaving] = useState(false);
  const [capabilities, setCapabilities] = useState<StudioExportCapabilities | null>(null);

  useEffect(() => {
    void listStudioProjects().then(setProjects);
    void authFetch('/api/studio/capabilities', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.formats) setCapabilities(data as StudioExportCapabilities);
      })
      .catch(() => {});
  }, []);

  const updateActiveProject = useCallback(
    (updater: (prev: StudioProject) => StudioProject, pushUndo = true) => {
      setActiveProject((prev) => {
        const next = updater(prev);
        if (pushUndo && next !== prev) {
          setUndoStack((s) => [...s.slice(-24), prev]);
          setRedoStack([]);
        }
        return next;
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setRedoStack((r) => [...r, activeProject]);
      setActiveProject(previous);
      return prev.slice(0, -1);
    });
  }, [activeProject]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const next = prev[prev.length - 1];
      setUndoStack((u) => [...u, activeProject]);
      setActiveProject(next);
      return prev.slice(0, -1);
    });
  }, [activeProject]);

  const handleSaveProject = useCallback(
    async (thumbnailDataUrl?: string) => {
      setSaving(true);
      try {
        const candidate: StudioProject = {
          ...activeProject,
          thumbnailDataUrl: thumbnailDataUrl || activeProject.thumbnailDataUrl,
          updatedAt: Date.now(),
        };
        const { project: saved, syncedToServer } = await saveStudioProject(candidate);
        setActiveProject(saved);
        setProjects((prev) => {
          const rest = prev.filter((p) => p.id !== saved.id);
          return [saved, ...rest];
        });
        onNotify?.(
          syncedToServer
            ? `Saved "${saved.name}" to workspace & server.`
            : `Saved "${saved.name}" locally in this browser.`,
          'success'
        );
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : 'Failed to save project.', 'error');
      } finally {
        setSaving(false);
      }
    },
    [activeProject, onNotify]
  );

  const handleStartCategory = (category: StudioCategory) => {
    if (category === 'sound') {
      setSection('sound');
      return;
    }
    if (category === 'extractor') {
      setSection('extractor');
      return;
    }
    if (category === 'projects') {
      setSection('projects');
      return;
    }
    if (category === 'export') {
      setSection('export');
      return;
    }
    const label = category
      .split('-')
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    const created = createBlankProject(category, `Untitled ${label}`);
    setUndoStack([]);
    setRedoStack([]);
    setActiveProject(created);
    setSection('editor');
  };

  const handleOpenProject = (proj: StudioProject) => {
    setUndoStack([]);
    setRedoStack([]);
    setActiveProject(proj);
    setSection('editor');
  };

  const handleAddAudioTrack = (track: StudioAudioTrack) => {
    updateActiveProject((prev) => ({
      ...prev,
      audioTracks: [...prev.audioTracks, track],
    }));
    onNotify?.(`Added "${track.name}" to timeline.`, 'success');
  };

  const navItems: Array<{ id: StudioSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'dashboard', label: 'Studio', icon: LayoutGrid },
    { id: 'editor', label: 'Editor', icon: PenTool },
    { id: 'sound', label: 'Sound', icon: Music },
    { id: 'extractor', label: 'Extractor', icon: FileAudio },
    { id: 'templates', label: 'Templates', icon: Sparkles },
    { id: 'projects', label: 'Projects', icon: FolderOpen },
    { id: 'export', label: 'Export', icon: Download },
  ];

  return (
    <div className="min-h-full bg-slate-950 text-slate-100 flex flex-col">
      {/* Compact Studio Sub-Navigation Bar */}
      <div className="bg-slate-900 border-b border-slate-800 px-3 sm:px-5 flex items-center gap-1 overflow-x-auto shrink-0">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`min-h-[44px] px-3 py-2 text-xs font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'border-sky-400 text-sky-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Active Studio View */}
      <div className="flex-1 flex flex-col min-h-0">
        {section === 'dashboard' && (
          <StudioDashboard
            projects={projects}
            onStartCategory={handleStartCategory}
            onOpenSection={setSection}
            onOpenProject={handleOpenProject}
          />
        )}

        {section === 'editor' && (
          <StudioCanvasEditor
            project={activeProject}
            onUpdateProject={updateActiveProject}
            onUndo={handleUndo}
            onRedo={handleRedo}
            canUndo={undoStack.length > 0}
            canRedo={redoStack.length > 0}
            onSave={handleSaveProject}
            onOpenExport={() => setSection('export')}
            saving={saving}
          />
        )}

        {section === 'sound' && (
          <StudioSoundView
            project={activeProject}
            capabilities={capabilities}
            onUpdateProject={updateActiveProject}
          />
        )}

        {section === 'extractor' && (
          <StudioVideoExtractorView
            capabilities={capabilities}
            onAddAudioTrack={handleAddAudioTrack}
          />
        )}

        {section === 'templates' && (
          <StudioTemplatesView
            onUseTemplate={(tplProj) => {
              setUndoStack([]);
              setRedoStack([]);
              setActiveProject(tplProj);
              setSection('editor');
              onNotify?.(`Opened template "${tplProj.name}".`, 'info');
            }}
          />
        )}

        {section === 'projects' && (
          <StudioProjectsView
            projects={projects}
            onOpenProject={handleOpenProject}
            onRenameProject={(id, newName) => {
              const target = projects.find((p) => p.id === id);
              if (!target) return;
              const updated = { ...target, name: newName, updatedAt: Date.now() };
              void saveStudioProject(updated).then(({ project: saved }) => {
                setProjects((prev) => prev.map((p) => (p.id === id ? saved : p)));
                if (activeProject.id === id) setActiveProject(saved);
              });
            }}
            onDuplicateProject={(proj) => {
              const clone = duplicateStudioProject(proj);
              void saveStudioProject(clone).then(({ project: saved }) => {
                setProjects((prev) => [saved, ...prev]);
                onNotify?.(`Duplicated "${proj.name}".`, 'success');
              });
            }}
            onDeleteProject={(id) => {
              void deleteStudioProject(id).then(() => {
                setProjects((prev) => prev.filter((p) => p.id !== id));
                onNotify?.('Project deleted.', 'info');
              });
            }}
            onImportProjectJson={(proj) => {
              void saveStudioProject(proj).then(({ project: saved }) => {
                setProjects((prev) => [saved, ...prev]);
                handleOpenProject(saved);
                onNotify?.(`Imported "${saved.name}".`, 'success');
              });
            }}
          />
        )}

        {section === 'export' && (
          <StudioExportView project={activeProject} capabilities={capabilities} />
        )}
      </div>
    </div>
  );
}
