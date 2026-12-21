'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Badge, Button, Card, EmptyState, ErrorBanner, Input, PageHeader, Select, Textarea } from '@/components/ui';
import { detectStacks, LanguageLogo, StackChip } from '@/components/stack-icon';

interface Project {
  id: string;
  name: string;
  description?: string;
  category: string;
  status: string;
  tags?: string[];
  createdAt: string;
}

interface Repo {
  id: string;
  projectId: string | null;
  name: string;
  description: string;
  origin: 'github' | 'local';
  github?: {
    owner: string;
    name: string;
    fullName: string;
    defaultBranch: string;
    private: boolean;
    language: string | null;
    htmlUrl: string;
  } | null;
  local?: {
    path: string;
    branch: string | null;
    dirty: boolean;
    ahead: number;
    behind: number;
  } | null;
  tags?: string[];
}

type GroupMode = 'owner-category' | 'category' | 'owner';

const CATEGORIES = ['web', 'backend', 'api', 'mobile', 'desktop', 'automation', 'devops', 'library', 'experimental', 'custom'];

const REPO_CATEGORY_LABELS: Record<string, string> = {
  web: 'Web / Frontend',
  backend: 'Backend / API',
  api: 'API',
  mobile: 'Mobile',
  desktop: 'Desktop',
  automation: 'Automation / QA',
  devops: 'DevOps / Scripts',
  'ai-ml': 'AI / ML',
  practice: 'Practice / DSA',
  library: 'Library / Package',
  experimental: 'Experimental',
  custom: 'Custom',
  other: 'Other',
};

function getRepoOwner(repo: Repo): string {
  return repo.github?.owner?.trim() || 'Local';
}

function classifyRepo(repo: Repo, projectsById: Map<string, Project>): string {
  if (repo.projectId) {
    const proj = projectsById.get(repo.projectId);
    if (proj?.category) return proj.category;
  }
  const hay = `${repo.name} ${repo.description} ${(repo.tags ?? []).join(' ')}`.toLowerCase();
  const lang = (repo.github?.language ?? '').toLowerCase();

  if (/\b(playwright|selenium|cypress|appium|jmeter|sqa|qa|manual-testing|api-testing|auto-health-check|test(ing)?)\b/.test(hay)) {
    return 'automation';
  }
  if (/\b(beecrowd|codeforces|hackerrank|leetcode|uva|atcoder|dsa|cp)\b/.test(hay)) {
    return 'practice';
  }
  if (lang === 'jupyter notebook' || /\b(yolo|classify|agroscan|ricescan|guava-ai|diagnose-rbc|image-processing|ml|ai)\b/.test(hay)) {
    return 'ai-ml';
  }
  if (/\b(devops|docker|k8s|kubernetes|terraform|windows-bat-apps|monitor|ci-cd)\b/.test(hay) || ['shell', 'batchfile', 'powershell', 'dockerfile', 'hcl'].includes(lang)) {
    return 'devops';
  }
  if (['kotlin', 'swift', 'dart', 'objective-c'].includes(lang) || /\b(android|ios|flutter|mobile|-app)\b/.test(hay)) {
    return 'mobile';
  }
  if (['html', 'css', 'scss', 'javascript', 'typescript', 'vue', 'svelte', 'php'].includes(lang) || /\b(web|webpage|website|portfolio|react|next|laravel|wordpress)\b/.test(hay)) {
    return 'web';
  }
  if (['python', 'java', 'c#', 'go', 'rust', 'ruby', 'c++', 'c'].includes(lang)) {
    return 'backend';
  }
  return 'other';
}

function formatCategory(cat: string): string {
  return REPO_CATEGORY_LABELS[cat] ?? cat;
}

export default function ProjectsPage() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('web');
  const [showForm, setShowForm] = useState(false);

  const [repoSearch, setRepoSearch] = useState('');
  const [groupMode, setGroupMode] = useState<GroupMode>('owner-category');
  const [ownerFilter, setOwnerFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.get<Project[]>('/projects') });
  const repos = useQuery({ queryKey: ['repositories'], queryFn: () => api.get<Repo[]>('/repositories') });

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
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['repositories'] });
    },
  });

  const assignProject = useMutation({
    mutationFn: ({ repoId, projectId }: { repoId: string; projectId: string | null }) =>
      api.patch(`/repositories/${repoId}`, { projectId }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['repositories'] });
      void qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  const openVsCode = useMutation({
    mutationFn: (repo: Repo) => {
      setOpeningId(repo.id);
      setNotice(null);
      return api.post<{ opened: true; path: string }>(`/repositories/${repo.id}/open-vscode`, {});
    },
    onSuccess: (data) => setNotice(`Opened ${data.path} in VS Code.`),
    onSettled: () => setOpeningId(null),
  });

  const projectsById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects.data ?? []) map.set(p.id, p);
    return map;
  }, [projects.data]);

  const enrichedRepos = useMemo(() => {
    return (repos.data ?? []).map((repo) => ({
      repo,
      owner: getRepoOwner(repo),
      category: classifyRepo(repo, projectsById),
    }));
  }, [repos.data, projectsById]);

  const ownerCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of enrichedRepos) {
      map.set(item.owner, (map.get(item.owner) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [enrichedRepos]);

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of enrichedRepos) {
      map.set(item.category, (map.get(item.category) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [enrichedRepos]);

  const repoCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of enrichedRepos) {
      if (item.repo.projectId) {
        map.set(item.repo.projectId, (map.get(item.repo.projectId) ?? 0) + 1);
      }
    }
    return map;
  }, [enrichedRepos]);

  const filteredRepos = useMemo(() => {
    const needle = repoSearch.trim().toLowerCase();
    return enrichedRepos.filter((item) => {
      if (ownerFilter !== 'all' && item.owner !== ownerFilter) return false;
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (!needle) return true;
      const hay = `${item.repo.name} ${item.owner} ${item.repo.github?.fullName ?? ''} ${item.repo.github?.language ?? ''} ${item.category} ${formatCategory(item.category)} ${item.repo.description}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [enrichedRepos, ownerFilter, categoryFilter, repoSearch]);

  const groupedByOwnerAndCategory = useMemo(() => {
    const ownerMap = new Map<string, Map<string, typeof filteredRepos>>();
    for (const item of filteredRepos) {
      let catMap = ownerMap.get(item.owner);
      if (!catMap) {
        catMap = new Map();
        ownerMap.set(item.owner, catMap);
      }
      const list = catMap.get(item.category) ?? [];
      list.push(item);
      catMap.set(item.category, list);
    }
    return [...ownerMap.entries()]
      .sort((a, b) => {
        const countA = [...a[1].values()].reduce((sum, list) => sum + list.length, 0);
        const countB = [...b[1].values()].reduce((sum, list) => sum + list.length, 0);
        return countB - countA || a[0].localeCompare(b[0]);
      })
      .map(([owner, catMap]) => ({
        owner,
        total: [...catMap.values()].reduce((sum, list) => sum + list.length, 0),
        categories: [...catMap.entries()]
          .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
          .map(([cat, items]) => ({ category: cat, items: items.sort((x, y) => x.repo.name.localeCompare(y.repo.name)) })),
      }));
  }, [filteredRepos]);

  const groupedByCategory = useMemo(() => {
    const map = new Map<string, typeof filteredRepos>();
    for (const item of filteredRepos) {
      const list = map.get(item.category) ?? [];
      list.push(item);
      map.set(item.category, list);
    }
    return [...map.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([cat, items]) => ({ category: cat, items: items.sort((x, y) => x.repo.name.localeCompare(y.repo.name)) }));
  }, [filteredRepos]);

  const groupedByOwner = useMemo(() => {
    const map = new Map<string, typeof filteredRepos>();
    for (const item of filteredRepos) {
      const list = map.get(item.owner) ?? [];
      list.push(item);
      map.set(item.owner, list);
    }
    return [...map.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .map(([owner, items]) => ({ owner, items: items.sort((x, y) => x.repo.name.localeCompare(y.repo.name)) }));
  }, [filteredRepos]);

  const anyError =
    projects.error || repos.error || createProject.error || deleteProject.error || assignProject.error || openVsCode.error;

  const renderRepoCard = (item: (typeof enrichedRepos)[number], showOwnerBadge: boolean, showCategoryBadge: boolean) => {
    const { repo, owner, category: cat } = item;
    const stacks = detectStacks(repo.name, repo.description, repo.github?.language);
    return (
      <div
        key={repo.id}
        className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-xs"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <LanguageLogo language={repo.github?.language} className="h-4.5 w-4.5 shrink-0" />
          <span className="truncate font-semibold">{repo.name}</span>
          <span className="truncate text-[11px] text-[var(--text-muted)]">
            {repo.github?.fullName ?? repo.local?.path ?? 'Local repository'}
          </span>
          {repo.github?.private && <Badge tone="warning">private</Badge>}
          {repo.github?.language && <Badge tone="accent">{repo.github.language}</Badge>}
          {stacks.map((s) => (
            <StackChip key={s.id} stack={s} />
          ))}
          {showCategoryBadge && <Badge tone="neutral">{formatCategory(cat)}</Badge>}
          {showOwnerBadge && <Badge tone="neutral">{owner === 'Local' ? 'Local' : `@${owner}`}</Badge>}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
            <span>{repo.local?.branch ?? repo.github?.defaultBranch ?? '—'}</span>
            {repo.local ? (
              <span className="tabular-nums">↑{repo.local.ahead} ↓{repo.local.behind}</span>
            ) : (
              <Badge tone="warning">unmapped</Badge>
            )}
          </div>
          {(projects.data?.length ?? 0) > 0 && (
            <select
              value={repo.projectId ?? ''}
              onChange={(e) => assignProject.mutate({ repoId: repo.id, projectId: e.target.value || null })}
              aria-label={`Assign ${repo.name} to a project`}
              className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 text-[11px] text-[var(--text)]"
            >
              <option value="">No project</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          )}
          {repo.local && (
            <Button
              variant="secondary"
              disabled={openingId === repo.id}
              onClick={() => openVsCode.mutate(repo)}
            >
              {openingId === repo.id ? 'Opening...' : 'VS Code'}
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-8">
      <div>
        <PageHeader
          title="Projects"
          description="Organize workspaces and browse all repositories grouped by user and category."
          actions={<Button onClick={() => setShowForm((v) => !v)}>{showForm ? 'Cancel' : 'New Project'}</Button>}
        />

        {anyError && <ErrorBanner message={(anyError as Error).message} />}
        {notice && (
          <div className="mb-4 rounded border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-3 py-2 text-xs">{notice}</div>
        )}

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
          <Card className="text-xs text-[var(--text-muted)]">
            No custom project groups created yet. All of your repositories are automatically listed below by user and category. Click <strong>New Project</strong> anytime to group specific repos, QA plans, defects, and environments together.
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {(projects.data ?? []).map((p) => (
              <Card key={p.id} className="flex flex-col justify-between gap-3">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-sm font-semibold">{p.name}</div>
                    <Badge tone={p.status === 'active' ? 'success' : 'neutral'}>{p.status}</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge tone="accent">{p.category}</Badge>
                    <Badge tone="neutral">{repoCountByProject.get(p.id) ?? 0} repos</Badge>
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

      <div className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">
              All Repositories ({filteredRepos.length}
              {filteredRepos.length !== enrichedRepos.length ? ` of ${enrichedRepos.length}` : ''})
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              {ownerCounts.length} user(s) • {categoryCounts.length} category group(s)
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['owner-category', 'User & Category'],
                ['category', 'Category'],
                ['owner', 'User'],
              ] as Array<[GroupMode, string]>
            ).map(([mode, label]) => (
              <Button
                key={mode}
                variant={groupMode === mode ? 'primary' : 'secondary'}
                onClick={() => setGroupMode(mode)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>

        <Card className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Search</label>
            <Input
              value={repoSearch}
              onChange={(e) => setRepoSearch(e.target.value)}
              placeholder="Search repo, user, language, category..."
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">User / Owner</label>
            <Select value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value)}>
              <option value="all">All users ({enrichedRepos.length})</option>
              {ownerCounts.map(([owner, count]) => (
                <option key={owner} value={owner}>
                  {owner === 'Local' ? 'Local' : `@${owner}`} ({count})
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Category</label>
            <Select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
              <option value="all">All categories ({enrichedRepos.length})</option>
              {categoryCounts.map(([cat, count]) => (
                <option key={cat} value={cat}>
                  {formatCategory(cat)} ({count})
                </option>
              ))}
            </Select>
          </div>
        </Card>

        {repos.isSuccess && filteredRepos.length === 0 ? (
          <EmptyState
            title="No matching repositories"
            description="Try clearing your search or filters, or import repositories from the Repositories page."
          />
        ) : groupMode === 'owner-category' ? (
          <div className="space-y-6">
            {groupedByOwnerAndCategory.map((ownerGroup) => (
              <Card key={ownerGroup.owner} className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold">
                      {ownerGroup.owner === 'Local' ? 'Local Repositories' : `@${ownerGroup.owner}`}
                    </h3>
                    <Badge tone="accent">{ownerGroup.total} repos</Badge>
                    <Badge tone="neutral">{ownerGroup.categories.length} categories</Badge>
                  </div>
                </div>
                <div className="space-y-4">
                  {ownerGroup.categories.map((catGroup) => (
                    <div key={`${ownerGroup.owner}-${catGroup.category}`} className="space-y-2">
                      <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-muted)]">
                        <span>{formatCategory(catGroup.category)}</span>
                        <Badge tone="neutral">{catGroup.items.length}</Badge>
                      </div>
                      <div className="space-y-1.5">
                        {catGroup.items.map((item) => renderRepoCard(item, false, false))}
                      </div>
                    </div>
                  ))}
                </div>
              </Card>
            ))}
          </div>
        ) : groupMode === 'category' ? (
          <div className="space-y-5">
            {groupedByCategory.map((catGroup) => (
              <Card key={catGroup.category} className="space-y-3">
                <div className="flex items-center gap-2 border-b border-[var(--border)] pb-2">
                  <h3 className="text-sm font-semibold">{formatCategory(catGroup.category)}</h3>
                  <Badge tone="accent">{catGroup.items.length} repos</Badge>
                </div>
                <div className="space-y-1.5">
                  {catGroup.items.map((item) => renderRepoCard(item, true, false))}
                </div>
              </Card>
            ))}
          </div>
        ) : (
          <div className="space-y-5">
            {groupedByOwner.map((ownerGroup) => (
              <Card key={ownerGroup.owner} className="space-y-3">
                <div className="flex items-center gap-2 border-b border-[var(--border)] pb-2">
                  <h3 className="text-sm font-semibold">
                    {ownerGroup.owner === 'Local' ? 'Local Repositories' : `@${ownerGroup.owner}`}
                  </h3>
                  <Badge tone="accent">{ownerGroup.items.length} repos</Badge>
                </div>
                <div className="space-y-1.5">
                  {ownerGroup.items.map((item) => renderRepoCard(item, false, true))}
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
