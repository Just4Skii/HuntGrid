import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Clock,
  Info,
  MessageSquareText,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { DEFAULT_FILTER_STATE } from '../data/demoFixtures';
import { runSearchIntentTask } from '../services/byokRouter';
import {
  fetchAiEntitlements,
  runPlatformAiJobSearch,
  sendPlatformAiChat,
  type UserEntitlements,
} from '../services/platformApi';
import { computeExplainableMatch } from '../swarm/matching';
import type {
  AiControlCenterState,
  CareerProfile,
  ChatMessage,
  FilterState,
  Opportunity,
  TrackedApplication,
} from '../types';
import { OpportunityCard } from './OpportunityCard';
import { EmptyState, SectionHeader, Sheet } from './ui/EditorialPrimitives';
import { isCareerProfileConfigured } from '../utils/profileHelpers';

export interface AiScavengerViewProps {
  filters: FilterState;
  onChangeFilters: (next: FilterState) => void;
  rankedResults: Array<{ opportunity: Opportunity; matchScore: number }>;
  aiState: AiControlCenterState;
  onUpdateAiState: (next: AiControlCenterState) => void;
  activeProfile: CareerProfile;
  tracked: Record<string, TrackedApplication>;
  onOpenOpportunity: (opp: Opportunity) => void;
  onSaveToggle: (opp: Opportunity) => void;
  onOpenInDiscover: () => void;
  onOpenAiControl: () => void;
  signedInEmail?: string | null;
  onOpenPricing?: () => void;
  onOpenAccountSync?: () => void;
}

const STARTER_PROMPTS = [
  'Find disability-inclusive bursaries or graduate programmes in South Africa',
  'Remote customer service or admin roles paying in USD eligible from South Africa',
  'Visa-sponsored healthcare, finance, or engineering roles in Germany',
  'Entry-level retail, logistics, or IT opportunities worldwide',
];

export function AiScavengerView({
  filters,
  onChangeFilters,
  rankedResults,
  aiState,
  onUpdateAiState,
  activeProfile,
  tracked,
  onOpenOpportunity,
  onSaveToggle,
  onOpenInDiscover,
  onOpenAiControl,
  signedInEmail = null,
  onOpenPricing,
  onOpenAccountSync,
}: AiScavengerViewProps) {
  const [assistantMode, setAssistantMode] = useState<'filter-assistant' | 'platform-chat' | 'platform-search'>('filter-assistant');
  const [entitlements, setEntitlements] = useState<UserEntitlements | null>(null);
  const [providerConfigured, setProviderConfigured] = useState<boolean>(false);
  const [platformSearchResults, setPlatformSearchResults] = useState<
    Array<{
      opportunity: Opportunity;
      matchScore: number;
      matchReasons: string[];
      freshnessStatus: string;
      sourceAttribution: string;
      applyUrl: string;
    }>
  >([]);

  useEffect(() => {
    let active = true;
    void (async () => {
      if (!signedInEmail) {
        if (active) setEntitlements(null);
        return;
      }
      const res = await fetchAiEntitlements();
      if (active && res.ok && res.entitlements) {
        setEntitlements(res.entitlements);
        setProviderConfigured(Boolean(res.provider?.configured));
      }
    })();
    return () => {
      active = false;
    };
  }, [signedInEmail]);
  const [messages, setMessages] = useState<ChatMessage[]>(() => [
    {
      id: 'scavenger-intro',
      role: 'assistant',
      content:
        'Describe what you want to hunt for in plain language (e.g. country, visa sponsorship, disability inclusion, bursaries, or German/remote roles). HuntGrid extracts transparent filter chips synced directly with your URL and Discover feed — even with zero AI keys.',
      timestampIso: new Date().toISOString(),
      mode: 'local-deterministic',
    },
  ]);
  const [promptInput, setPromptInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const activeProvider = aiState.assignments['search-intent'].provider;
  const hasKey = aiState.keys[activeProvider].apiKey.trim().length >= 8;

  const handleRunPrompt = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isRunning) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: trimmed,
      timestampIso: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setPromptInput('');
    setIsRunning(true);
    setStatusNotice(null);

    try {
      if (assistantMode === 'platform-chat') {
        if (!signedInEmail) {
          setStatusNotice('Sign in to use HuntGrid Platform AI (10 free messages/day). Ordinary search and BYOK require no sign-in.');
          onOpenAccountSync?.();
          return;
        }
        const chatRes = await sendPlatformAiChat({
          message: trimmed,
          history: messages
            .filter((m) => m.id !== 'scavenger-intro')
            .slice(-6)
            .map((m) => ({ role: m.role, content: m.content })),
          careerSummary: isCareerProfileConfigured(activeProfile)
            ? {
                skills: activeProfile.skills,
                targetRoles: activeProfile.targetRoles,
                experienceLevel: activeProfile.experienceLevel,
                qualification: activeProfile.qualification,
                countryCode: activeProfile.countryCode,
              }
            : undefined,
        });
        if (chatRes.entitlements) {
          setEntitlements(chatRes.entitlements);
        }
        if (chatRes.ok && chatRes.reply) {
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              content: chatRes.reply!,
              timestampIso: new Date().toISOString(),
              mode: 'live-byok',
              modelUsed: `HuntGrid AI (${chatRes.model ?? 'DeepSeek'})`,
            },
          ]);
        } else {
          setStatusNotice(
            chatRes.error || 'Platform AI request failed. No daily allowance was consumed.'
          );
        }
        return;
      }

      if (assistantMode === 'platform-search') {
        if (!signedInEmail) {
          setStatusNotice('Sign in to use Grounded AI Job Search (5 free AI searches/day). Manual filtering remains unlimited.');
          onOpenAccountSync?.();
          return;
        }
        const searchRes = await runPlatformAiJobSearch({
          query: trimmed,
          history: messages
            .filter((m) => m.id !== 'scavenger-intro')
            .slice(-4)
            .map((m) => ({ role: m.role, content: m.content })),
          candidateListings: rankedResults.map((r) => r.opportunity).slice(0, 100),
        });
        if (searchRes.entitlements) {
          setEntitlements(searchRes.entitlements);
        }
        if (searchRes.ok && Array.isArray(searchRes.results)) {
          setPlatformSearchResults(searchRes.results);
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              content: `${searchRes.summary ?? 'Grounded AI search complete.'}\nMatched ${searchRes.results!.length} real listings (no invented jobs).`,
              timestampIso: new Date().toISOString(),
              mode: 'live-byok',
              modelUsed: 'HuntGrid AI Job Search',
            },
          ]);
        } else {
          setStatusNotice(
            searchRes.error || 'Grounded AI Job Search could not complete. No search allowance was charged.'
          );
        }
        return;
      }

      const res = await runSearchIntentTask({
        prompt: trimmed,
        state: aiState,
        signal: controller.signal,
        onStateChange: onUpdateAiState,
      });

      const extracted = res.data.appliedFilters;
      // Start fresh from DEFAULT_FILTER_STATE (preserving user currency/sort) so old prompt filters never leak!
      const nextFilters: FilterState = {
        ...DEFAULT_FILTER_STATE,
        targetCurrency: filters.targetCurrency,
        sortBy: filters.sortBy,
        ...extracted,
        region: 'All',
      };
      onChangeFilters(nextFilters);

      if (res.notification) {
        setStatusNotice(res.notification);
      }

      const aiMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: `${res.data.summary}\nApplied filters synced with your URL & Discover feed.`,
        timestampIso: new Date().toISOString(),
        appliedFilters: extracted,
        mode: res.mode,
        modelUsed: res.modelUsed,
        warnings: res.notification ? [res.notification] : undefined,
      };
      setMessages((prev) => [...prev, aiMsg]);
    } finally {
      setIsRunning(false);
    }
  };

  const activeChips: Array<{ key: string; label: string; onClear: () => void }> = [];
  if (filters.query) {
    activeChips.push({
      key: 'query',
      label: `Query: "${filters.query}"`,
      onClear: () => onChangeFilters({ ...filters, query: '' }),
    });
  }
  if (filters.country !== 'All') {
    activeChips.push({
      key: 'country',
      label: `Country: ${filters.country}`,
      onClear: () => onChangeFilters({ ...filters, country: 'All', region: 'All' }),
    });
  }
  if (filters.category !== 'All') {
    activeChips.push({
      key: 'category',
      label: `Type: ${filters.category}`,
      onClear: () => onChangeFilters({ ...filters, category: 'All' }),
    });
  }
  const workModeLabels: Record<string, string> = {
    'remote-worldwide': 'Remote Worldwide',
    'remote-country': 'Remote (Country)',
    'remote-region': 'Remote (Regional)',
    hybrid: 'Hybrid',
    onsite: 'On-site',
  };
  if (filters.workMode !== 'All') {
    activeChips.push({
      key: 'workMode',
      label: `Mode: ${workModeLabels[filters.workMode] ?? filters.workMode}`,
      onClear: () => onChangeFilters({ ...filters, workMode: 'All' }),
    });
  }
  if (filters.disabilityFriendlyOnly) {
    activeChips.push({
      key: 'disability',
      label: 'Disability-Inclusive Only',
      onClear: () =>
        onChangeFilters({ ...filters, disabilityFriendlyOnly: false }),
    });
  }
  if (filters.visaSponsorshipOnly) {
    activeChips.push({
      key: 'visa',
      label: 'Visa Sponsorship Only',
      onClear: () => onChangeFilters({ ...filters, visaSponsorshipOnly: false }),
    });
  }

  return (
    <div className="page-container" style={{ maxWidth: '1320px' }}>
      <SectionHeader
        kicker="Natural-language filter builder"
        title="Search Assistant"
        subtitle="Describe what you are looking for in everyday words. HuntGrid turns your request into editable search filters — works free with zero AI keys, or even smarter with your own optional AI key."
        actions={
          <>
            <button type="button" className="btn-secondary" onClick={onOpenAiControl}>
              <span>{hasKey ? `BYOK: ${activeProvider.toUpperCase()}` : 'Configure Optional AI Key'}</span>
            </button>
            <button type="button" className="btn-primary" onClick={onOpenInDiscover}>
              <span>Open in Discover ({rankedResults.length})</span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </>
        }
      />

      {!hasKey && (
        <Sheet subtle ariaLabel="Deterministic fallback notice">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
            <Info size={16} color="var(--emerald)" />
            <span>
              <strong>Built-In Assistant Active:</strong> Ordinary natural-language filtering works free
              with zero AI keys. Switch below to <strong>HuntGrid Platform AI</strong> (server-metered
              DeepSeek allowances; third-party AI processing applies) or connect your own{' '}
              <strong>Browser BYOK</strong> key independently.
            </span>
          </div>
        </Sheet>
      )}

      {/* Mode Switcher + Live Daily Platform AI Allowances */}
      <div style={{ marginTop: '12px' }}>
      <Sheet ariaLabel="Platform AI mode and daily allowances">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            <button
              type="button"
              className={assistantMode === 'filter-assistant' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setAssistantMode('filter-assistant')}
            >
              <span>Filter Builder (Free / BYOK)</span>
            </button>
            <button
              type="button"
              className={assistantMode === 'platform-chat' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setAssistantMode('platform-chat')}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>Career Assistant Chat</span>
            </button>
            <button
              type="button"
              className={assistantMode === 'platform-search' ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setAssistantMode('platform-search')}
            >
              <Sparkles size={14} aria-hidden="true" />
              <span>Grounded AI Job Search</span>
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <span className="badge">
              Plan: {entitlements ? entitlements.displayName : 'Free (10 chat / 5 search daily)'}
            </span>
            {entitlements && (
              <>
                <span className="badge">
                  Chat left: {entitlements.chat.remaining}/{entitlements.chat.dailyLimit}
                </span>
                <span className="badge">
                  AI Search left: {entitlements.search.remaining}/{entitlements.search.dailyLimit}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--ink-secondary)' }}>
                  <Clock size={12} aria-hidden="true" />
                  Resets midnight SAST
                </span>
              </>
            )}
            {!providerConfigured && assistantMode !== 'filter-assistant' && (
              <span style={{ color: 'var(--ink-muted)' }}>
                Server DeepSeek key pending configuration
              </span>
            )}
            {onOpenPricing && (
              <button type="button" className="btn-ghost" onClick={onOpenPricing}>
                <span>View Plans</span>
              </button>
            )}
          </div>
        </div>
      </Sheet>
      </div>

      {statusNotice && (
        <div
          style={{
            marginTop: '10px',
            padding: '9px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--amber-bg)',
            border: '1px solid var(--amber-border)',
            color: 'var(--amber-ink)',
            fontSize: '12.5px',
          }}
        >
          {statusNotice}
        </div>
      )}

      <div className="grid-2" style={{ marginTop: '14px', alignItems: 'start' }}>
        {/* Left: Conversation + Editable Filter Chips */}
        <Sheet ariaLabel="AI Scavenger conversation">
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              maxHeight: '380px',
              overflowY: 'auto',
              marginBottom: '14px',
            }}
          >
            {messages.map((m) => (
              <div
                key={m.id}
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border)',
                  background: m.role === 'user' ? 'var(--emerald-soft)' : 'var(--bg-tint)',
                  alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                  maxWidth: '94%',
                  fontSize: '13px',
                  whiteSpace: 'pre-wrap',
                }}
              >
                <div
                  className="mono"
                  style={{
                    fontSize: '10.5px',
                    color: 'var(--ink-muted)',
                    marginBottom: '4px',
                  }}
                >
                  {m.role === 'user'
                    ? 'You'
                    : m.mode === 'live-byok'
                    ? `AI · ${m.modelUsed ?? activeProvider}`
                    : 'Built-In Assistant'}
                </div>
                {m.content}
              </div>
            ))}
          </div>

          {/* Transparent Editable Filter Chips */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border)',
              background: 'var(--bg-paper)',
              marginBottom: '12px',
            }}
          >
            <div className="field-label">
              <span>Active Synced Filter Chips (Editable Before or After Search)</span>
              <span className="mono">{activeChips.length} active</span>
            </div>
            {activeChips.length === 0 ? (
              <span style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                No active filters — showing all opportunities matched against &ldquo;{activeProfile.label}&rdquo;.
              </span>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {activeChips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    className="chip active"
                    onClick={chip.onClear}
                    title="Click to remove filter"
                  >
                    <span>{chip.label}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Starter Prompts */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '12px' }}>
            {STARTER_PROMPTS.map((sp) => (
              <button
                key={sp}
                type="button"
                className="chip"
                onClick={() => void handleRunPrompt(sp)}
              >
                <MessageSquareText size={12} color="var(--accent)" aria-hidden="true" />
                <span>{sp}</span>
              </button>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRunPrompt(promptInput);
            }}
            style={{ display: 'flex', gap: '8px' }}
          >
            <input
              aria-label="Ask AI Scavenger"
              className="input-control"
              placeholder="e.g. Remote customer service, nursing, accounting, trades, or IT roles..."
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
            />
            {isRunning ? (
              <button
                type="button"
                className="btn-accent"
                onClick={() => abortRef.current?.abort()}
              >
                <Square size={14} aria-hidden="true" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                className="btn-primary"
                disabled={!promptInput.trim()}
              >
                <Send size={14} aria-hidden="true" />
                <span>Hunt</span>
              </button>
            )}
          </form>
        </Sheet>

        {/* Right: Live Synced Matches */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 4px',
            }}
          >
            <span style={{ fontSize: '13.5px', fontWeight: 700 }}>
              Synced Matches ({rankedResults.length})
            </span>
            <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
              Profile: {activeProfile.label}
            </span>
          </div>

          {assistantMode === 'platform-search' && platformSearchResults.length > 0 ? (
            platformSearchResults.map((entry) => (
              <div key={entry.opportunity.id} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <OpportunityCard
                  opportunity={entry.opportunity}
                  match={
                    isCareerProfileConfigured(activeProfile)
                      ? computeExplainableMatch(entry.opportunity, activeProfile)
                      : undefined
                  }
                  targetCurrency={filters.targetCurrency}
                  tracked={tracked[entry.opportunity.id]}
                  onOpenDetail={onOpenOpportunity}
                  onSaveToggle={onSaveToggle}
                />
                {entry.matchReasons.length > 0 && (
                  <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', padding: '0 8px' }}>
                    <strong>Why it matched:</strong> {entry.matchReasons.join(' · ')} ({entry.sourceAttribution})
                  </div>
                )}
              </div>
            ))
          ) : rankedResults.length === 0 ? (
            <EmptyState
              icon={<MessageSquareText size={20} />}
              title="No live matches for these filters"
              description="Click any active chip on the left to broaden your search, or refresh live feeds in Sources."
            />
          ) : (
            rankedResults.slice(0, 8).map(({ opportunity }) => (
              <OpportunityCard
                key={opportunity.id}
                opportunity={opportunity}
                match={
                  isCareerProfileConfigured(activeProfile)
                    ? computeExplainableMatch(opportunity, activeProfile)
                    : undefined
                }
                targetCurrency={filters.targetCurrency}
                tracked={tracked[opportunity.id]}
                onOpenDetail={onOpenOpportunity}
                onSaveToggle={onSaveToggle}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
