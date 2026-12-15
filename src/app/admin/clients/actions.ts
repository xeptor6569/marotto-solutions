'use server';

import { prisma } from '@/lib/prisma';
import { revalidatePath } from 'next/cache';
import { requireAdminAction } from '@/lib/require-admin-session';
import { normalizeClientIds } from '@/lib/client-selection';

export interface ClientFormData {
    name: string;
    email?: string;
    phone?: string;
    address?: string;
    notes?: string;
}

export async function getClients() {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    try {
        const clients = await prisma.client.findMany({
            orderBy: [{ isProspect: 'desc' }, { createdAt: 'desc' }],
        });
        return { success: true, clients };
    } catch (error) {
        console.error('Error fetching clients:', error);
        return { success: false, error: 'Failed to fetch clients' };
    }
}

export async function createClient(data: ClientFormData) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    try {
        const client = await prisma.client.create({
            data: { ...data, isProspect: false },
        });
        revalidatePath('/admin/clients');
        revalidatePath('/admin');
        return { success: true, client };
    } catch (error) {
        console.error('Error creating client:', error);
        return { success: false, error: 'Failed to create client' };
    }
}

export async function updateClient(id: string, data: ClientFormData) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    try {
        const client = await prisma.client.update({
            where: { id },
            data,
        });
        revalidatePath('/admin/clients');
        revalidatePath('/admin');
        return { success: true, client };
    } catch (error) {
        console.error('Error updating client:', error);
        return { success: false, error: 'Failed to update client' };
    }
}

export async function deleteClient(id: string) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    try {
        await prisma.client.delete({
            where: { id },
        });
        revalidatePath('/admin/clients');
        revalidatePath('/admin');
        return { success: true };
    } catch (error) {
        console.error('Error deleting client:', error);
        return { success: false, error: 'Failed to delete client' };
    }
}

export async function deleteClients(ids: string[]) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false as const, error: gate.error };

    const uniqueIds = normalizeClientIds(ids);
    if (uniqueIds.length === 0) {
        return { success: false as const, error: 'No clients selected' };
    }

    try {
        const result = await prisma.client.deleteMany({
            where: { id: { in: uniqueIds } },
        });
        revalidatePath('/admin/clients');
        revalidatePath('/admin');
        return { success: true as const, count: result.count };
    } catch (error) {
        console.error('Error deleting clients:', error);
        return { success: false as const, error: 'Failed to delete selected clients' };
    }
}

/** Promote a website prospect (or re-opened inquiry) to a full client. */
export async function promoteClientToFull(id: string) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    try {
        await prisma.client.update({
            where: { id },
            data: { isProspect: false },
        });
        revalidatePath('/admin/clients');
        revalidatePath('/admin');
        return { success: true };
    } catch (error) {
        console.error('Error promoting client:', error);
        return { success: false, error: 'Failed to update client' };
    }
}
