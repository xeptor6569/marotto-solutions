'use client';

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertDialog, Badge, Box, Button, Card, Checkbox, DropdownMenu, Flex, IconButton, Table, Text, TextField } from "@radix-ui/themes";
import { Briefcase, Edit, Mail, MapPin, MoreHorizontal, Phone, Search, Trash2, X } from "lucide-react";
import Link from "next/link";
import ClientForm from "@/app/admin/clients/ClientForm";
import DeleteClientButton from "@/app/admin/clients/DeleteClientButton";
import PromoteClientButton from "@/app/admin/clients/PromoteClientButton";
import { deleteClients } from "@/app/admin/clients/actions";
import EmptyState from "@/components/EmptyState";
import FilterChips, { type FilterChipOption } from "@/components/FilterChips";
import { useToast } from "@/components/ui/Toaster";
import {
    summarizeClientSelection,
    toggleSelectionWithRange,
    toggleVisibleSelection,
} from "@/lib/client-selection";
import { matchesSmartQuery } from "@/lib/smart-search";

export type AdminClientRow = {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    address: string | null;
    notes: string | null;
    isProspect: boolean;
    /** ISO string when passed from a Server Component to this client list */
    createdAt: string | Date;
};

type ClientFilter = "all" | "clients" | "prospects";

function newJobHref(client: AdminClientRow): string {
    return `/admin/jobs/create?clientId=${encodeURIComponent(client.id)}&name=${encodeURIComponent(`${client.name} job`)}`;
}

function telHref(phone: string): string {
    return `tel:${phone.replace(/[^+\d]/g, "")}`;
}

export default function AdminClientsList({
    clients,
    initialClientId = "",
}: {
    clients: AdminClientRow[];
    /** From /admin/clients?client=, so a global-search hit opens that one record. */
    initialClientId?: string;
}) {
    const router = useRouter();
    const toast = useToast();
    const [query, setQuery] = useState("");
    const [filter, setFilter] = useState<ClientFilter>("all");
    const [pinnedClientId, setPinnedClientId] = useState(initialClientId);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [isPending, startTransition] = useTransition();
    const lastToggledIdRef = useRef<string | null>(null);
    const shiftKeyRef = useRef(false);

    const prospectCount = clients.filter((c) => c.isProspect).length;
    const filterOptions: FilterChipOption<ClientFilter>[] = prospectCount > 0
        ? [
            { value: "all", label: "All", count: clients.length },
            { value: "clients", label: "Clients", count: clients.length - prospectCount },
            { value: "prospects", label: "Prospects", count: prospectCount },
        ]
        : [];

    const filtered = useMemo(() => {
        return clients.filter((client) => {
            if (pinnedClientId && client.id !== pinnedClientId) return false;
            const matchesQuery = matchesSmartQuery(query, [
                client.name,
                client.email,
                { value: client.phone ?? "", kind: "phone" },
                client.address,
                client.notes,
            ]);
            const matchesFilter = filter === "all"
                || (filter === "prospects" ? client.isProspect : !client.isProspect);
            return matchesQuery && matchesFilter;
        });
    }, [clients, query, filter, pinnedClientId]);

    const visibleIds = useMemo(() => filtered.map((c) => c.id), [filtered]);

    // Intersect with current `clients` so records deleted individually drop out automatically.
    const selectedClients = useMemo(
        () => clients.filter((c) => selectedIds.has(c.id)),
        [clients, selectedIds],
    );
    const selectedIdSet = useMemo(
        () => new Set(selectedClients.map((c) => c.id)),
        [selectedClients],
    );
    const selectionSummary = useMemo(
        () => summarizeClientSelection(selectedClients),
        [selectedClients],
    );

    const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIdSet.has(id));
    const someVisibleSelected = visibleIds.some((id) => selectedIdSet.has(id));

    const toggleRow = (id: string) => {
        const useRange = shiftKeyRef.current;
        shiftKeyRef.current = false;
        setSelectedIds((prev) =>
            toggleSelectionWithRange(prev, visibleIds, id, lastToggledIdRef.current, useRange),
        );
        lastToggledIdRef.current = id;
    };

    const toggleAllVisible = () => {
        setSelectedIds((prev) => toggleVisibleSelection(prev, visibleIds));
    };

    const clearSelection = () => {
        setSelectedIds(new Set());
        lastToggledIdRef.current = null;
    };

    const handleBulkDelete = () => {
        const ids = selectedClients.map((c) => c.id);
        if (ids.length === 0) return;
        const deletedLabel = selectionSummary.label;
        startTransition(async () => {
            const result = await deleteClients(ids);
            if (result.success) {
                setConfirmOpen(false);
                clearSelection();
                toast({ title: `Deleted ${deletedLabel}` });
                router.refresh();
            } else {
                toast({
                    title: "Could not delete selected records",
                    description: result.error || "Please try again.",
                    tone: "error",
                });
            }
        });
    };

    const filtersActive = query.trim() !== "" || filter !== "all" || pinnedClientId !== "";
    const clearPin = () => {
        setPinnedClientId("");
        if (initialClientId) router.replace("/admin/clients");
    };
    const clearFilters = () => {
        setQuery("");
        setFilter("all");
        clearPin();
    };

    return (
        <Flex direction="column" gap="4">
            <Card size="2" className="list-filter-card">
                <Flex gap="4" wrap="wrap" align="end">
                    <Box style={{ flex: 1, minWidth: "min(100%, 220px)" }}>
                        <TextField.Root
                            size="3"
                            placeholder="Search by name, email, phone, or address…"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            aria-label="Search clients"
                        >
                            <TextField.Slot>
                                <Search size={16} />
                            </TextField.Slot>
                            {query ? (
                                <TextField.Slot>
                                    <IconButton size="1" variant="ghost" color="gray" onClick={() => setQuery("")} aria-label="Clear search">
                                        <X size={14} />
                                    </IconButton>
                                </TextField.Slot>
                            ) : null}
                        </TextField.Root>
                    </Box>
                    <FilterChips label="Show" options={filterOptions} value={filter} onChange={setFilter} />
                </Flex>
            </Card>

            {pinnedClientId ? (
                <Flex align="center" justify="between" gap="3">
                    <Text size="2" color="gray">Showing the client opened from search.</Text>
                    <Button size="1" variant="ghost" color="gray" onClick={clearPin}>Show all clients</Button>
                </Flex>
            ) : null}

            {selectedClients.length > 0 ? (
                <Card className="list-bulk-toolbar">
                    <Flex align="center" justify="between" gap="3" wrap="wrap">
                        <Text size="2" weight="bold">{selectionSummary.label} selected</Text>
                        <Flex gap="2" wrap="wrap">
                            <Button
                                size="2"
                                variant="solid"
                                color="red"
                                onClick={() => setConfirmOpen(true)}
                                disabled={isPending}
                            >
                                <Trash2 size={14} /> Delete ({selectedClients.length})
                            </Button>
                            <Button size="2" variant="ghost" color="gray" onClick={clearSelection} disabled={isPending}>
                                <X size={14} /> Clear
                            </Button>
                        </Flex>
                    </Flex>
                </Card>
            ) : null}

            <AlertDialog.Root
                open={confirmOpen}
                onOpenChange={(open) => {
                    if (!isPending) setConfirmOpen(open);
                }}
            >
                <AlertDialog.Content style={{ maxWidth: 460 }}>
                    <AlertDialog.Title>Delete {selectionSummary.label}?</AlertDialog.Title>
                    <AlertDialog.Description size="2">
                        This action cannot be undone. Any linked jobs, contracts, or calendar events will be kept without a linked client.
                    </AlertDialog.Description>
                    {selectionSummary.previewNames.length > 0 ? (
                        <Box mt="3" p="3" style={{ background: "var(--gray-a2)", borderRadius: "var(--radius-3)" }}>
                            <Flex direction="column" gap="1">
                                {selectionSummary.previewNames.map((name, idx) => (
                                    <Text key={`${name}-${idx}`} size="2" truncate>{name}</Text>
                                ))}
                                {selectionSummary.overflowCount > 0 ? (
                                    <Text size="1" color="gray">
                                        and {selectionSummary.overflowCount} more
                                    </Text>
                                ) : null}
                            </Flex>
                        </Box>
                    ) : null}

                    <Flex gap="3" mt="4" justify="end">
                        <AlertDialog.Cancel>
                            <Button variant="soft" color="gray" disabled={isPending}>
                                Cancel
                            </Button>
                        </AlertDialog.Cancel>
                        <Button variant="solid" color="red" onClick={handleBulkDelete} loading={isPending} disabled={isPending}>
                            Delete {selectionSummary.label}
                        </Button>
                    </Flex>
                </AlertDialog.Content>
            </AlertDialog.Root>

            {filtered.length === 0 ? (
                <EmptyState
                    compact
                    icon={Search}
                    title="No clients match"
                    description="Try a different name, email, or phone number."
                    action={filtersActive ? (
                        <Button size="2" variant="soft" onClick={clearFilters}>Clear filters</Button>
                    ) : undefined}
                />
            ) : (
                <>
                    <div className="list-mobile">
                        <Flex align="center" justify="between" gap="2" px="1">
                            <Text
                                as="label"
                                size="2"
                                color="gray"
                                style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}
                            >
                                <Checkbox
                                    checked={allVisibleSelected ? true : (someVisibleSelected ? "indeterminate" : false)}
                                    onCheckedChange={toggleAllVisible}
                                    aria-label="Select all visible"
                                />
                                Select all ({filtered.length})
                            </Text>
                        </Flex>
                        {filtered.map((client) => (
                            <div key={client.id} className="list-row-card list-row-card--stacked">
                                <Flex justify="between" align="start" gap="2">
                                    <Flex align="start" gap="3" style={{ minWidth: 0, flex: 1 }}>
                                        <Box pt="1">
                                            <Checkbox
                                                checked={selectedIdSet.has(client.id)}
                                                onClick={(e) => { shiftKeyRef.current = e.shiftKey; }}
                                                onCheckedChange={() => toggleRow(client.id)}
                                                aria-label={`Select ${client.name}`}
                                            />
                                        </Box>
                                        <Box style={{ minWidth: 0, flex: 1 }}>
                                            <Flex align="center" gap="2" wrap="wrap">
                                                <Text size="3" weight="bold">{client.name}</Text>
                                                {client.isProspect ? <Badge color="amber" variant="soft" radius="full">Prospect</Badge> : null}
                                            </Flex>
                                            {client.address ? (
                                                <Text as="div" size="1" color="gray" truncate>{client.address.split("\n")[0]}</Text>
                                            ) : null}
                                            {client.notes ? (
                                                <Text as="div" size="1" color="gray" mt="1" className="clamp-2">{client.notes}</Text>
                                            ) : null}
                                        </Box>
                                    </Flex>
                                    <DropdownMenu.Root>
                                        <DropdownMenu.Trigger>
                                            <IconButton variant="ghost" color="gray" size="2" aria-label={`More actions for ${client.name}`}>
                                                <MoreHorizontal size={18} />
                                            </IconButton>
                                        </DropdownMenu.Trigger>
                                        <DropdownMenu.Content align="end">
                                            <DropdownMenu.Item asChild>
                                                <Link href={newJobHref(client)}><Briefcase size={14} /> New job</Link>
                                            </DropdownMenu.Item>
                                        </DropdownMenu.Content>
                                    </DropdownMenu.Root>
                                </Flex>
                                <div className="contact-actions">
                                    {client.phone ? (
                                        <Button asChild size="2" variant="soft">
                                            <a href={telHref(client.phone)}><Phone size={14} /> Call</a>
                                        </Button>
                                    ) : null}
                                    {client.email ? (
                                        <Button asChild size="2" variant="soft">
                                            <a href={`mailto:${client.email}`}><Mail size={14} /> Email</a>
                                        </Button>
                                    ) : null}
                                    <ClientForm
                                        client={client}
                                        trigger={<Button size="2" variant="soft" color="gray"><Edit size={14} /> Edit</Button>}
                                    />
                                    {client.isProspect ? (
                                        <PromoteClientButton clientId={client.id} clientName={client.name} size="2" />
                                    ) : (
                                        <DeleteClientButton clientId={client.id} clientName={client.name} size="2" />
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>

                    <Card className="list-desktop list-table-card">
                        <div className="list-table-scroll">
                            <Table.Root style={{ minWidth: 800 }}>
                                <Table.Header>
                                    <Table.Row>
                                        <Table.ColumnHeaderCell style={{ width: 40 }}>
                                            <Checkbox
                                                checked={allVisibleSelected ? true : (someVisibleSelected ? "indeterminate" : false)}
                                                onCheckedChange={toggleAllVisible}
                                                aria-label="Select all visible"
                                            />
                                        </Table.ColumnHeaderCell>
                                        <Table.ColumnHeaderCell>Name</Table.ColumnHeaderCell>
                                        <Table.ColumnHeaderCell>Contact</Table.ColumnHeaderCell>
                                        <Table.ColumnHeaderCell>Address</Table.ColumnHeaderCell>
                                        <Table.ColumnHeaderCell>Added</Table.ColumnHeaderCell>
                                        <Table.ColumnHeaderCell><span className="visually-hidden">Actions</span></Table.ColumnHeaderCell>
                                    </Table.Row>
                                </Table.Header>
                                <Table.Body>
                                    {filtered.map((client) => (
                                        <Table.Row key={client.id} align="center">
                                            <Table.Cell>
                                                <Checkbox
                                                    checked={selectedIdSet.has(client.id)}
                                                    onClick={(e) => { shiftKeyRef.current = e.shiftKey; }}
                                                    onCheckedChange={() => toggleRow(client.id)}
                                                    aria-label={`Select ${client.name}`}
                                                />
                                            </Table.Cell>
                                            <Table.Cell>
                                                <Flex align="center" gap="2" wrap="wrap">
                                                    <Text weight="bold">{client.name}</Text>
                                                    {client.isProspect ? (
                                                        <Badge color="amber" variant="soft" size="1" radius="full">Prospect</Badge>
                                                    ) : null}
                                                </Flex>
                                                {client.notes ? (
                                                    <Text as="div" size="1" color="gray" truncate style={{ maxWidth: 280 }}>{client.notes}</Text>
                                                ) : null}
                                            </Table.Cell>
                                            <Table.Cell>
                                                <Flex direction="column" gap="1">
                                                    {client.email ? (
                                                        <a href={`mailto:${client.email}`} className="contact-link">
                                                            <Mail size={13} aria-hidden /> {client.email}
                                                        </a>
                                                    ) : null}
                                                    {client.phone ? (
                                                        <a href={telHref(client.phone)} className="contact-link">
                                                            <Phone size={13} aria-hidden /> {client.phone}
                                                        </a>
                                                    ) : null}
                                                    {!client.email && !client.phone ? <Text size="2" color="gray">—</Text> : null}
                                                </Flex>
                                            </Table.Cell>
                                            <Table.Cell>
                                                {client.address ? (
                                                    <Flex align="start" gap="1">
                                                        <MapPin size={13} style={{ marginTop: 3, flexShrink: 0, color: "var(--gray-10)" }} aria-hidden />
                                                        <Text size="2" style={{ whiteSpace: "pre-line" }}>{client.address}</Text>
                                                    </Flex>
                                                ) : (
                                                    <Text size="2" color="gray">—</Text>
                                                )}
                                            </Table.Cell>
                                            <Table.Cell>
                                                <Text size="2" className="ui-figure">
                                                    {new Date(client.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
                                                </Text>
                                            </Table.Cell>
                                            <Table.Cell>
                                                <Flex gap="2" justify="end" align="center">
                                                    {client.isProspect ? (
                                                        <PromoteClientButton clientId={client.id} clientName={client.name} size="1" />
                                                    ) : null}
                                                    <Button asChild size="1" variant="soft">
                                                        <Link href={newJobHref(client)}><Briefcase size={12} /> Job</Link>
                                                    </Button>
                                                    <ClientForm
                                                        client={client}
                                                        trigger={
                                                            <IconButton size="1" variant="soft" color="gray" aria-label={`Edit ${client.name}`}>
                                                                <Edit size={13} />
                                                            </IconButton>
                                                        }
                                                    />
                                                    <DeleteClientButton clientId={client.id} clientName={client.name} />
                                                </Flex>
                                            </Table.Cell>
                                        </Table.Row>
                                    ))}
                                </Table.Body>
                            </Table.Root>
                        </div>
                    </Card>
                </>
            )}
        </Flex>
    );
}
