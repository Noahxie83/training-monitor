import React, { useState } from 'react';
import type { GroupGpuCardAttribution, GroupHostGpuSection, TaskGroupProjection } from '../../shared/groups';
import { getLoadTier } from '../utils/format';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

const GIB = 1024 ** 3;

/** Exact GiB readout (1 decimal) used by the segmented VRAM legend. */
export function formatGiB(bytes: number | null | undefined, unknown = '—'): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return unknown;
  return `${(Math.max(0, bytes) / GIB).toFixed(1)} GiB`;
}

function percentOf(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

type WaitingMember = TaskGroupProjection['waitingMembers'][number];

export function waitingReasonLabel(
  member: Pick<WaitingMember, 'errorCode' | 'phase'>,
  t: (key: string, params?: Record<string, string | number | boolean | null | undefined>) => string,
): string {
  switch (member.errorCode) {
    case 'GPU_SHARING_WAITING':
      return t('campaign.waitReasonSharing');
    case 'GPU_FREE_MEMORY_LOW':
      return t('campaign.waitReasonMemory');
    case 'DISK_SPACE_LOW':
    case 'STATE_DISK_SPACE_LOW':
      return t('campaign.waitReasonDisk');
    case 'GPU_UNAVAILABLE':
      return t('campaign.waitReasonGpuUnavailable');
    default:
      if (member.phase === 'countdown') return t('campaign.waitReasonCountdown');
      if (member.phase === 'starting') return t('campaign.waitReasonStarting');
      return t('campaign.waitReasonIdle');
  }
}

function GpuCard({
  card,
  hostLabel,
  highlightedTaskId,
  onFocusWorker,
}: {
  card: GroupGpuCardAttribution;
  hostLabel: string;
  highlightedTaskId?: string | null;
  onFocusWorker?: (taskId: string) => void;
}) {
  const { t } = useI18n();
  const tier = getLoadTier(card.utilPct);
  // Free memory is only ever drawn from a real reading: an unknown remainder is hatched and
  // labelled "unknown", never shown as free.
  const freeKnown = card.freeBytes !== null && Number.isFinite(card.freeBytes);
  const total = card.totalBytes ?? (freeKnown ? card.groupUsedBytes + card.otherUsedBytes + card.freeBytes! : 0);
  const groupPct = percentOf(card.groupUsedBytes, total);
  const otherPct = percentOf(card.otherUsedBytes, total);
  const unknownPct = freeKnown ? 0 : Math.max(0, 100 - groupPct - otherPct);
  const freeText = freeKnown ? formatGiB(card.freeBytes) : t('campaign.gpuUnknown');
  const readout = t('campaign.gpuReadout', {
    group: formatGiB(card.groupUsedBytes),
    other: formatGiB(card.otherUsedBytes),
    free: freeText,
    total: formatGiB(card.totalBytes, t('campaign.gpuUnknown')),
  });
  const model = card.name ? card.name.replace(/^NVIDIA\s+(GeForce\s+)?/i, '') : null;

  return (
    <article
      className={`campaign-gpu-card ${card.isGroupActive ? 'is-group-active' : 'is-foreign'}`}
      aria-label={t('campaign.gpuCardAria', { device: card.deviceId, host: hostLabel })}
    >
      <div className="campaign-gpu-card-head">
        <div className="campaign-gpu-ident">
          <span className="gpu-card-id">{card.deviceId}</span>
          {model && (
            <span className="gpu-card-model" title={card.name ?? undefined}>
              {model}
            </span>
          )}
        </div>
        <span className={`gpu-load-pill load-tier-${tier}`} title={t('campaign.gpuUtilTitle')}>
          {card.utilPct === null ? t('app.unobserved') : `${Math.round(card.utilPct)}%`}
        </span>
      </div>

      {(card.tempC !== null || card.powerDrawW !== null) && (
        <div className="gpu-card-env-meta">
          {card.tempC !== null && (
            <span className="gpu-card-env-item tabular-num">
              <Icon name="thermometer" size={11} />
              {`${Math.round(card.tempC)}°C`}
            </span>
          )}
          {card.powerDrawW !== null && (
            <span className="gpu-card-env-item tabular-num">
              <Icon name="zap" size={11} />
              {`${Math.round(card.powerDrawW)}W${card.powerLimitW !== null ? ` / ${Math.round(card.powerLimitW)}W` : ''}`}
            </span>
          )}
        </div>
      )}

      <div className="vram-segment-bar" role="img" aria-label={readout}>
        <span className="vram-segment is-group" style={{ width: `${groupPct}%` }} />
        <span className="vram-segment is-other" style={{ width: `${otherPct}%` }} />
        {unknownPct > 0 && <span className="vram-segment is-unknown" style={{ width: `${unknownPct}%` }} />}
      </div>
      <div className="vram-legend tabular-num">
        <span className="vram-legend-item is-group">
          <span className="vram-swatch is-group" />
          {t('campaign.gpuGroupSeg')} {formatGiB(card.groupUsedBytes)}
        </span>
        <span className="vram-legend-item is-other">
          <span className="vram-swatch is-other" />
          {t('campaign.gpuOtherSeg')} {formatGiB(card.otherUsedBytes)}
        </span>
        <span className={`vram-legend-item ${freeKnown ? 'is-free' : 'is-unknown'}`} title={freeKnown ? undefined : t('campaign.gpuFreeUnknownHint')}>
          <span className={`vram-swatch ${freeKnown ? 'is-free' : 'is-unknown'}`} />
          {t('campaign.gpuFreeSeg')} {freeText}
        </span>
        <span className="vram-legend-total">/ {formatGiB(card.totalBytes, t('campaign.gpuUnknown'))}</span>
      </div>

      {(card.workers.length > 0 || card.estimatedByCard) && (
        <div className="campaign-worker-chips">
          {card.workers.map((worker) => (
            <button
              key={`${worker.taskId}:${worker.pid ?? 'countdown'}`}
              type="button"
              className={`campaign-worker-chip ${worker.status === 'countdown' ? 'is-countdown' : ''} ${highlightedTaskId === worker.taskId ? 'is-highlighted' : ''}`}
              aria-label={t('campaign.gpuWorkerChipAria', { label: worker.label })}
              title={worker.pid !== null ? `PID ${worker.pid}` : t('campaign.gpuCountdownChip')}
              onClick={() => onFocusWorker?.(worker.taskId)}
            >
              <span className="campaign-worker-chip-name">{worker.label}</span>
              <span className="tabular-num">
                {worker.status === 'countdown'
                  ? t('campaign.gpuCountdownChip')
                  : worker.memoryBytes !== null
                    ? formatGiB(worker.memoryBytes)
                    : t('campaign.gpuEstimated')}
              </span>
            </button>
          ))}
          {card.estimatedByCard && (
            <span className="campaign-estimated-tag" title={t('campaign.gpuEstimatedHint')}>
              <Icon name="info" size={11} />
              {t('campaign.gpuEstimated')}
            </span>
          )}
        </div>
      )}
    </article>
  );
}

export function CampaignGpuMatrix({
  sections,
  waitingMembers,
  hostLabels,
  highlightedTaskId,
  onFocusWorker,
}: {
  sections: GroupHostGpuSection[];
  waitingMembers: TaskGroupProjection['waitingMembers'];
  hostLabels: ReadonlyMap<string, string>;
  highlightedTaskId?: string | null;
  onFocusWorker?: (taskId: string) => void;
}) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const activeCount = sections.reduce((sum, section) => sum + section.activeCardCount, 0);
  const totalCount = sections.reduce((sum, section) => sum + section.totalCardCount, 0);

  return (
    <section className="campaign-section campaign-gpu-section" aria-labelledby="campaign-gpu-title">
      <div className="campaign-section-head">
        <h3 id="campaign-gpu-title" className="campaign-section-title">
          <Icon name="gpu" size={14} />
          {t('campaign.gpuTitle')}
        </h3>
        <div className="segmented-control" role="group" aria-label={t('campaign.gpuFilterAria')}>
          <button type="button" className="segmented-btn tabular-num" aria-pressed={!showAll} onClick={() => setShowAll(false)}>
            {t('campaign.gpuOnlyGroup', { count: activeCount })}
          </button>
          <button type="button" className="segmented-btn tabular-num" aria-pressed={showAll} onClick={() => setShowAll(true)}>
            {t('campaign.gpuShowAll', { count: totalCount })}
          </button>
        </div>
      </div>

      {totalCount === 0 ? (
        <div className="campaign-inline-empty">{t('campaign.gpuNoDevices')}</div>
      ) : (
        <div className="campaign-gpu-hosts">
          {sections.map((section) => {
            const cards = showAll ? section.cards : section.cards.filter((card) => card.isGroupActive);
            const label = hostLabels.get(section.hostId) ?? section.hostLabel;
            return (
              <div key={section.hostId} className="campaign-gpu-host" role="group" aria-label={label}>
                <div className="campaign-gpu-host-head">
                  <span
                    className={`host-status-dot ${
                      section.connection === 'connected'
                        ? 'dot-connected'
                        : section.connection === 'disconnected'
                          ? 'dot-disconnected'
                          : section.connection === 'connecting'
                            ? 'dot-connecting'
                            : 'dot-unobserved'
                    }`}
                  />
                  <strong>{label}</strong>
                  <span className="campaign-gpu-host-count tabular-num">
                    {t('campaign.gpuHostCards', { active: section.activeCardCount, total: section.totalCardCount })}
                  </span>
                </div>
                {cards.length === 0 ? (
                  <div className="campaign-inline-empty">
                    {section.totalCardCount === 0 ? t('campaign.gpuNoDevices') : t('campaign.gpuNoGroupCards')}
                  </div>
                ) : (
                  <div className="campaign-gpu-grid">
                    {cards.map((card) => (
                      <GpuCard
                        key={`${section.hostId}:${card.deviceId}`}
                        card={card}
                        hostLabel={label}
                        highlightedTaskId={highlightedTaskId}
                        onFocusWorker={onFocusWorker}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {waitingMembers.length > 0 && (
        <div className="campaign-waiting-strip" role="group" aria-label={t('campaign.waitingTitle', { count: waitingMembers.length })}>
          <span className="campaign-waiting-title">
            <Icon name="hourglass" size={12} />
            {t('campaign.waitingTitle', { count: waitingMembers.length })}
          </span>
          {waitingMembers.map((member) => (
            <button
              key={member.taskId}
              type="button"
              className={`campaign-waiting-chip ${highlightedTaskId === member.taskId ? 'is-highlighted' : ''}`}
              title={member.message ?? undefined}
              onClick={() => onFocusWorker?.(member.taskId)}
            >
              <strong>{member.label}</strong>
              <span className="text-muted">({hostLabels.get(member.hostId) ?? member.hostId})</span>
              <span>· {waitingReasonLabel(member, t)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
