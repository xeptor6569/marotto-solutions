import { describe, expect, it } from 'vitest';
import {
    normalizeClientIds,
    summarizeClientSelection,
    toggleSelectionWithRange,
    toggleVisibleSelection,
} from '@/lib/client-selection';

describe('normalizeClientIds', () => {
    it('trims, drops empty entries, and deduplicates while preserving order', () => {
        expect(normalizeClientIds(['  a ', '', 'b', 'a', '   ', 'c', 'b'])).toEqual(['a', 'b', 'c']);
    });

    it('returns empty array for empty input', () => {
        expect(normalizeClientIds([])).toEqual([]);
    });
});

describe('summarizeClientSelection', () => {
    it('labels prospects-only selections accurately', () => {
        expect(summarizeClientSelection([{ name: 'Spam Bot', isProspect: true }])).toMatchObject({
            total: 1,
            clientCount: 0,
            prospectCount: 1,
            label: '1 prospect',
            previewNames: ['Spam Bot'],
            overflowCount: 0,
        });

        expect(summarizeClientSelection([
            { name: 'Bot 1', isProspect: true },
            { name: 'Bot 2', isProspect: true },
        ])).toMatchObject({
            total: 2,
            label: '2 prospects',
        });
    });

    it('labels clients-only selections accurately', () => {
        expect(summarizeClientSelection([{ name: 'Alice', isProspect: false }]).label).toBe('1 client');
        expect(summarizeClientSelection([
            { name: 'Alice', isProspect: false },
            { name: 'Bob', isProspect: false },
        ]).label).toBe('2 clients');
    });

    it('labels mixed client and prospect selections and caps preview names', () => {
        const summary = summarizeClientSelection([
            { name: 'Alice', isProspect: false },
            { name: 'Bot 1', isProspect: true },
            { name: 'Bot 2', isProspect: true },
            { name: 'Bot 3', isProspect: true },
            { name: 'Bot 4', isProspect: true },
            { name: 'Bot 5', isProspect: true },
            { name: '  ', isProspect: true },
        ], 5);

        expect(summary).toEqual({
            total: 7,
            clientCount: 1,
            prospectCount: 6,
            label: '1 client and 6 prospects',
            previewNames: ['Alice', 'Bot 1', 'Bot 2', 'Bot 3', 'Bot 4'],
            overflowCount: 2,
        });
    });
});

describe('toggleVisibleSelection', () => {
    it('selects all visible rows while keeping off-filter selections', () => {
        const next = toggleVisibleSelection(new Set(['hidden-1', 'v-1']), ['v-1', 'v-2', 'v-3']);
        expect(Array.from(next)).toEqual(['hidden-1', 'v-1', 'v-2', 'v-3']);
    });

    it('clears all visible rows when every visible row is already selected', () => {
        const next = toggleVisibleSelection(new Set(['hidden-1', 'v-1', 'v-2']), ['v-1', 'v-2']);
        expect(Array.from(next)).toEqual(['hidden-1']);
    });
});

describe('toggleSelectionWithRange', () => {
    const visible = ['a', 'b', 'c', 'd', 'e'];

    it('toggles a single row without shift', () => {
        expect(Array.from(toggleSelectionWithRange(new Set(), visible, 'b', 'a', false))).toEqual(['b']);
        expect(Array.from(toggleSelectionWithRange(new Set(['b']), visible, 'b', 'a', false))).toEqual([]);
    });

    it('selects an inclusive range when shift-clicking an unchecked target', () => {
        const next = toggleSelectionWithRange(new Set(['b']), visible, 'e', 'b', true);
        expect(Array.from(next)).toEqual(['b', 'c', 'd', 'e']);
    });

    it('works in reverse order and deselects when shift-clicking a checked target', () => {
        const next = toggleSelectionWithRange(new Set(['a', 'b', 'c', 'd']), visible, 'b', 'd', true);
        expect(Array.from(next)).toEqual(['a']);
    });

    it('falls back to single toggle if anchor is not visible', () => {
        const next = toggleSelectionWithRange(new Set(), visible, 'c', 'not-visible', true);
        expect(Array.from(next)).toEqual(['c']);
    });
});
