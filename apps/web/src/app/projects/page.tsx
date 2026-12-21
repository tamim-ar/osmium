'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader, Select, Textarea } from '@/components/ui';

interface Project {
  id: string;
  name: string;
  description?: string;
  category: string;
  status: string;
  tags?: string[];
  createdAt: string;
}

const CATEGORIES = ['web', 'backend', 'api', 'mobile', 'desktop', 'automation', 'devops', 'library', 'experimental', 'custom'];

export default function ProjectsPage() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('web');
  const [showForm, setShowForm] = useState(false);

  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.get<Project[]>('/projects') });

  const createProject = useMutation({
    mutationFn: () => api.post<Project>('/projects', { name: name.trim(), description: description.trim() || undefined, category }),
    onSuccess: () => {
      setName('');
      setDescription('');
      setShowForm(false);
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['activity'] });
    },
  });

  const deleteProject = useMutation({
    mutationFn: (id: string) => api.delete(`/projects/${id}?confirm=true`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['projects'] }),
  });

  return (
    <div>
      <PageHeader
        title="Projects"
        description="Organize applications, APIs, mobile apps, and QA suites inside local workspaces."
        actions={<Button onClick={() => setShowForm((v) => !v)}>{showForm ? 'Cancel' : 'New Project'}</Button>}
      />

      {projects.isError && <ErrorBanner message={(projects.error as Error).message} />}
      {createProject.isError && <ErrorBanner message={(createProject.error as Error).message} />}

      {showForm && (
        <Card className="mb-6">
          <form
            className="grid grid-cols-1 gap-3 md:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim()) return;
              createProject.mutate();
            }}
          >
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Project Name</label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Payments Platform" required />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Category</label>
              <Select value={category} onChange={(e) => setCategory(e.target.value)}>
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </Select>
            </div>
            <div className="md:col-span-2">
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Description</label>
              <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} placeholder="Brief overview of this project..." />
            </div>
            <div className="flex justify-end md:col-span-2">
              <Button type="submit" disabled={createProject.isPending}>
                {createProject.isPending ? 'Creating...' : 'Create Project'}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {projects.isSuccess && projects.data.length === 0 ? (
        <EmptyState title="No projects yet" description="Create your first project to organize repositories, QA plans, defects, and environments." />
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {(projects.data ?? []).map((p) => (
            <Card key={p.id} className="flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="text-sm font-semibold">{p.name}</div>
                  <Badge tone={p.status === 'active' ? 'success' : 'neutral'}>{p.status}</Badge>
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <Badge tone="accent">{p.category}</Badge>
                </div>
                {p.description && <p className="mt-2 text-xs text-[var(--text-muted)]">{p.description}</p>}
              </div>
              <div className="flex items-center justify-between border-t border-[var(--border)] pt-2 text-[11px] text-[var(--text-muted)]">
                <span>{new Date(p.createdAt).toLocaleDateString()}</span>
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm(`Delete project "${p.name}"?`)) deleteProject.mutate(p.id);
                  }}
                  className="text-[var(--danger)] hover:underline"
                >
                  Delete
                </button>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
