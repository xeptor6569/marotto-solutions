export interface SelectableClient {
    id: string;
    name: string;
    isProspect: boolean;
}

export interface ClientSelectionSummary {
    total: number;
    clientCount: number;
    prospectCount: number;
    /** Human-readable count label, e.g. "3 prospects", "2 clients", or "2 clients and 3 prospects". */
    label: string;
    /** Up to `maxPreview` display names for confirmation dialogs. */
    previewNames: string[];
    /** Number of selected items beyond `previewNames`. */
    overflowCount: number;
}

/** Trim, drop empty entries, and deduplicate client IDs while preserving order. */
export function normalizeClientIds(ids: readonly string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of ids) {
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

export function summarizeClientSelection(
    items: ReadonlyArray<Pick<SelectableClient, 'name' | 'isProspect'>>,
    maxPreview = 5,
): ClientSelectionSummary {
    let clientCount = 0;
    let prospectCount = 0;
    for (const item of items) {
        if (item.isProspect) prospectCount++;
        else clientCount++;
    }
    const total = clientCount + prospectCount;

    let label: string;
    if (total === 0) {
        label = '0 clients';
    } else if (clientCount === 0) {
        label = prospectCount === 1 ? '1 prospect' : `${prospectCount} prospects`;
    } else if (prospectCount === 0) {
        label = clientCount === 1 ? '1 client' : `${clientCount} clients`;
    } else {
        const cLabel = clientCount === 1 ? '1 client' : `${clientCount} clients`;
        const pLabel = prospectCount === 1 ? '1 prospect' : `${prospectCount} prospects`;
        label = `${cLabel} and ${pLabel}`;
    }

    const previewNames = items
        .slice(0, Math.max(0, maxPreview))
        .map((item) => item.name.trim() || 'Unnamed');

    return {
        total,
        clientCount,
        prospectCount,
        label,
        previewNames,
        overflowCount: Math.max(0, total - previewNames.length),
    };
}

/** Toggle all currently visible IDs on or off while keeping off-filter selections intact. */
export function toggleVisibleSelection(
    current: ReadonlySet<string>,
    visibleIds: readonly string[],
): Set<string> {
    const next = new Set(current);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => current.has(id));
    for (const id of visibleIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
    }
    return next;
}

/** Toggle one row, or the inclusive visible range from `anchorId` to `targetId` when Shift-clicked. */
export function toggleSelectionWithRange(
    current: ReadonlySet<string>,
    visibleIds: readonly string[],
    targetId: string,
    anchorId: string | null,
    useRange: boolean,
): Set<string> {
    const next = new Set(current);
    const shouldSelect = !current.has(targetId);

    if (useRange && anchorId) {
        const anchorIndex = visibleIds.indexOf(anchorId);
        const targetIndex = visibleIds.indexOf(targetId);
        if (anchorIndex !== -1 && targetIndex !== -1) {
            const start = Math.min(anchorIndex, targetIndex);
            const end = Math.max(anchorIndex, targetIndex);
            for (let i = start; i <= end; i++) {
                if (shouldSelect) next.add(visibleIds[i]);
                else next.delete(visibleIds[i]);
            }
            return next;
        }
    }

    if (shouldSelect) next.add(targetId);
    else next.delete(targetId);
    return next;
}
