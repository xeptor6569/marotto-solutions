'use server';

import { signOut } from '@/lib/auth';
import { DocumentData, Customer, DocumentType, PaymentEntry, PaymentKind, PaymentMethodKey, WorkflowStatus } from '@/lib/types';
import { saveNewDocument, getNextNumber, getDocumentById, deleteDocument } from '@/lib/data';
import { parseLineItemsFromFormData } from '@/lib/parse-line-items';
import {
    parseChoiceGroupsFromFormData,
    parsePackagesFromFormData,
} from '@/lib/parse-document-options';
import {
    buildOptionSelection,
    documentDisplayTotal,
    documentHasOptions,
    isOptionSelectionComplete,
    resolveSelectedLineItems,
    sanitizeOptionSelection,
} from '@/lib/document-options';
import { parseEstimatedHours } from '@/lib/job-estimated-hours';
import {
    buildDepositInvoiceDraft,
    type DepositMode,
} from '@/lib/deposit-invoice';
import { buildConvertedDocument, canConvert } from '@/lib/convert-document';
import { hasPendingApprovalLines } from '@/lib/pending-client-approval';
import { createJob, getJobById, getJobOptions } from '@/lib/jobs';
import { DOC_LABEL, suggestDocumentTitle } from '@/lib/document-labels';
import { setFlash } from '@/lib/flash-server';
import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { isDatabaseConfigured } from '@/lib/prisma';
import { buildServiceLabelMap, getMoneyFormat, getPublicSite } from '@/lib/branding';
import { buildDocumentId } from '@/lib/document-numbering';
import { getDocumentNumbering } from '@/lib/document-numbering-server';
import { upsertProspectFromQuoteRequest } from '@/lib/quote-intake';
import {
    sendQuoteRequestAdminEmail,
    sendQuoteRequestConfirmationEmail,
} from '@/lib/quote-request-email';
import {
    checkQuoteRateLimit,
    extractClientIp,
    FORM_TOKEN_FIELD_NAME,
    HONEYPOT_FIELD_NAME,
    isTurnstileConfigured,
    TURNSTILE_FIELD_NAME,
    validateQuoteInput,
    verifyQuoteFormToken,
    verifyTurnstileToken,
} from '@/lib/quote-spam-guard';
import {
    parseFormStatus,
    resolveDocumentStatus,
    validateRecordPayment,
} from '@/lib/document-save';
import { recordInvoicePayment } from '@/lib/invoice-payments';
import {
    requireAdminAction,
    requireAdminActionOrRedirect,
} from '@/lib/require-admin-session';

function getPaymentKind(raw: string | null): PaymentKind {
    if (raw === 'down_payment') return 'down_payment';
    if (raw === 'final') return 'final';
    return 'partial';
}

export async function createDepositInvoiceAction(input: {
    sourceDocumentId: string;
    mode: DepositMode;
    value: number;
}): Promise<{ success: false; error: string } | never> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const sourceId = input.sourceDocumentId?.trim();
    if (!sourceId) {
        return { success: false, error: 'Source document is required.' };
    }

    try {
        const source = await getDocumentById(sourceId);
        if (!source || (source.type !== 'quote' && source.type !== 'estimate')) {
            return { success: false, error: 'Source quote or estimate not found.' };
        }
        if (documentHasOptions(source) && !isOptionSelectionComplete(source)) {
            return {
                success: false,
                error: 'Select a package and required material options before creating a deposit invoice.',
            };
        }

        const number = await getNextNumber('invoice');
        const doc = buildDepositInvoiceDraft(source, number, input.mode, input.value, await getMoneyFormat(), await getDocumentNumbering());
        await saveNewDocument(doc);

        revalidatePath('/admin');
        revalidatePath('/admin/invoices');
        revalidatePath(`/admin/${source.type}s`);
        revalidatePath(`/admin/${source.type}s/${source.id}`);
        revalidatePath(`/admin/invoices/${doc.id}`);
        revalidatePath(`/admin/invoices/${doc.id}/edit`);

        await setFlash(`Deposit invoice ${doc.id} created`, 'success', 'It is a draft. Review the amount, then issue it to the client.');
        redirect(`/admin/invoices/${doc.id}/edit`);
    } catch (error) {
        if (error && typeof error === 'object' && 'digest' in error) {
            const digest = String((error as { digest?: string }).digest ?? '');
            if (digest.startsWith('NEXT_REDIRECT')) {
                throw error;
            }
        }
        console.error('Failed to create deposit invoice', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: message };
    }
}

export async function createConvertedDocumentAction(input: {
    sourceDocumentId: string;
    targetType: DocumentType;
    confirmPending?: boolean;
}): Promise<{ success: false; error: string; requiresConfirmation?: boolean } | never> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const sourceId = input.sourceDocumentId?.trim();
    if (!sourceId) {
        return { success: false, error: 'Source document is required.' };
    }

    try {
        const source = await getDocumentById(sourceId);
        if (!source) {
            return { success: false, error: 'Source document not found.' };
        }
        if (!canConvert(source.type, input.targetType)) {
            return { success: false, error: 'This conversion is not supported.' };
        }

        if (
            input.targetType === 'invoice'
            && documentHasOptions(source)
            && !isOptionSelectionComplete(source)
        ) {
            return {
                success: false,
                error: 'Select a package and required material options before converting to an invoice.',
            };
        }

        if (
            input.targetType === 'invoice'
            && hasPendingApprovalLines(resolveSelectedLineItems(source))
            && !input.confirmPending
        ) {
            return {
                success: false,
                requiresConfirmation: true,
                error: 'This document has scope pending client approval. Confirm to bill all line items on the invoice.',
            };
        }

        const number = await getNextNumber(input.targetType);
        const doc = buildConvertedDocument(source, input.targetType, number, await getDocumentNumbering());
        await saveNewDocument(doc);

        revalidatePath('/admin');
        revalidatePath(`/admin/${input.targetType}s`);
        revalidatePath(`/admin/${source.type}s`);
        revalidatePath(`/admin/${source.type}s/${source.id}`);
        revalidatePath(`/admin/${input.targetType}s/${doc.id}`);
        revalidatePath(`/admin/${input.targetType}s/${doc.id}/edit`);

        await setFlash(`Converted to ${DOC_LABEL[input.targetType].toLowerCase()} ${doc.id}`, 'success', 'It is a draft. Review it, then send it to the client.');
        redirect(`/admin/${input.targetType}s/${doc.id}/edit`);
    } catch (error) {
        if (error && typeof error === 'object' && 'digest' in error) {
            const digest = String((error as { digest?: string }).digest ?? '');
            if (digest.startsWith('NEXT_REDIRECT')) {
                throw error;
            }
        }
        console.error('Failed to convert document', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: message };
    }
}

export type DocumentSaveState = { error?: string };

/**
 * Saves a document from the editor. Used with useActionState: validation and
 * storage failures come back as `{ error }` so the form stays filled in;
 * success redirects (with a flash toast) to the document or `redirectTo`.
 */
export async function createInvoiceAction(
    _prev: DocumentSaveState | undefined,
    formData: FormData,
): Promise<DocumentSaveState> {
    await requireAdminActionOrRedirect('/admin');
    const documentId = formData.get('documentId') as string | null;
    const createdAt = (formData.get('createdAt') as string) || new Date().toISOString();
    const redirectToInput = ((formData.get('redirectTo') as string) || '').trim();
    const number = Number(formData.get('number'));
    const date = formData.get('date') as string;
    const dueDate = formData.get('dueDate') as string;
    const notes = (formData.get('notes') as string) || '';
    const title = ((formData.get('title') as string) || '').trim();
    const type = (formData.get('type') as string) as DocumentType || 'invoice';
    const currentStatus = parseFormStatus(formData.get('currentStatus') as string | null, 'draft');
    const formStatus = parseFormStatus(formData.get('status') as string | null, currentStatus);
    const intent = formData.get('intent') as string | null;
    const paymentAmount = Number(formData.get('paymentAmount') || 0);
    const paymentDate = (formData.get('paymentDate') as string) || new Date().toISOString().split('T')[0];
    const paymentMethod = (formData.get('paymentMethod') as string) || '';
    const paymentNotes = (formData.get('paymentNotes') as string) || '';
    const selectedClientId = (formData.get('clientId') as string) || '';
    const selectedJobId = (formData.get('jobId') as string) || '';

    const warrantyEnabled = formData.has('warrantyEnabled');
    const warrantyText = ((formData.get('warrantyText') as string) || '').trim();
    const warrantyTitle = ((formData.get('warrantyTitle') as string) || '').trim();
    const warranty = (warrantyEnabled && warrantyText)
        ? { enabled: true, title: warrantyTitle || undefined, text: warrantyText }
        : undefined;

    const customizeMethods = formData.has('customizePaymentMethods');
    const allPaymentMethodKeys: PaymentMethodKey[] = ['cash', 'check', 'zelle', 'cashApp', 'paypal', 'venmo', 'applePay', 'stripe'];
    const enabledMethods = allPaymentMethodKeys.filter((key) => formData.has(`invoiceMethod.${key}`));
    const stripeLink = ((formData.get('invoiceStripeLink') as string) || '').trim();
    const stripeNote = ((formData.get('invoiceStripeNote') as string) || '').trim();
    const paymentOverrides = (type === 'invoice' && (customizeMethods || stripeLink))
        ? {
            ...(customizeMethods ? { customizeMethods: true, enabledMethods } : {}),
            ...(stripeLink ? { stripeLink, ...(stripeNote ? { stripeNote } : {}) } : {}),
        }
        : undefined;

    const customer: Customer = {
        id: crypto.randomUUID(),
        name: formData.get('customerName') as string,
        email: formData.get('customerEmail') as string,
        address: formData.get('customerAddress') as string,
        phone: ((formData.get('customerPhone') as string) || '').trim() || undefined,
        clientId: selectedClientId || undefined,
        jobId: selectedJobId || undefined,
    };

    const items = parseLineItemsFromFormData(formData);
    if (items.length === 0) {
        return { error: 'Add at least one line item before saving.' };
    }
    if (!((formData.get('customerName') as string) || '').trim()) {
        return { error: 'Add the client name before saving.' };
    }

    let resolvedTitle = title;
    if (!resolvedTitle) {
        let jobName: string | undefined;
        if (selectedJobId) {
            try {
                const job = await getJobById(selectedJobId);
                jobName = job?.name;
            } catch {
                // Ignore — title suggestion can fall back to line items.
            }
        }
        resolvedTitle = suggestDocumentTitle(items, jobName) || '';
    }

    const supportsOptions = type === 'estimate' || type === 'quote';
    const estimatedHours = supportsOptions
        ? parseEstimatedHours(formData.get('estimatedHours'))
        : undefined;
    const packages = supportsOptions ? parsePackagesFromFormData(formData) : undefined;
    const choiceGroups = supportsOptions ? parseChoiceGroupsFromFormData(formData) : undefined;

    let existingOptionSelection: DocumentData['optionSelection'];
    if (supportsOptions && documentId) {
        try {
            const existing = await getDocumentById(documentId);
            if (existing && (existing.type === 'estimate' || existing.type === 'quote')) {
                existingOptionSelection = existing.optionSelection;
            }
        } catch {
            // Ignore — new docs or missing prior selection.
        }
    }

    const optionSelection = supportsOptions
        ? sanitizeOptionSelection({
            packages,
            choiceGroups,
            optionSelection: existingOptionSelection,
        })
        : undefined;

    const displayTotal = supportsOptions
        ? documentDisplayTotal({
            lineItems: items,
            packages,
            choiceGroups,
            optionSelection,
        })
        : items.reduce((acc, item) => acc + item.total, 0);
    const subtotal = displayTotal;
    const total = displayTotal;

    const existingPayments = initialDataPayments(formData);
    const existingPaidAmount = Number(formData.get('paidAmount') || 0)
        || existingPayments.reduce((acc, payment) => acc + payment.amount, 0);
    const existingBalanceDue = Math.max(0, total - existingPaidAmount);

    if (type === 'invoice' && intent === 'record_payment') {
        const paymentError = validateRecordPayment(paymentAmount, existingBalanceDue, await getMoneyFormat());
        if (paymentError) {
            return { error: paymentError };
        }
    }

    const status = resolveDocumentStatus({
        type,
        intent,
        formStatus,
        balanceDue: existingBalanceDue,
        paidAmount: existingPaidAmount,
    });

    const doc: DocumentData = {
        id: documentId || buildDocumentId(type, number, await getDocumentNumbering()),
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
        number,
        type,
        date,
        dueDate,
        customer,
        jobId: selectedJobId || undefined,
        lineItems: items,
        subtotal,
        total,
        notes,
        status,
        tags: [],
        createdAt,
        updatedAt: new Date().toISOString(),
        payments: existingPayments,
        paidAmount: existingPaidAmount,
        balanceDue: existingBalanceDue,
        ...(warranty ? { warranty } : {}),
        ...(paymentOverrides ? { paymentOverrides } : {}),
        ...((type === 'estimate' || type === 'quote') && formData.get('workflowStatus')
            ? { workflowStatus: formData.get('workflowStatus') as WorkflowStatus }
            : {}),
        ...(estimatedHours !== undefined ? { estimatedHours } : {}),
        ...(supportsOptions && packages && packages.length > 0 ? { packages } : {}),
        ...(supportsOptions && choiceGroups && choiceGroups.length > 0 ? { choiceGroups } : {}),
        ...(supportsOptions && optionSelection ? { optionSelection } : {}),
    };

    let createdReceiptId: string | null = null;

    doc.balanceDue = Math.max(0, doc.total - (doc.paidAmount || 0));
    doc.status = resolveDocumentStatus({
        type,
        intent,
        formStatus,
        balanceDue: doc.balanceDue,
        paidAmount: doc.paidAmount || 0,
    });

    try {
        if (type === 'invoice' && intent === 'record_payment' && paymentAmount > 0) {
            const result = await recordInvoicePayment({
                invoice: doc,
                amount: paymentAmount,
                date: paymentDate,
                method: paymentMethod || undefined,
                notes: paymentNotes || undefined,
                kind: getPaymentKind(formData.get('paymentKind') as string | null),
            });
            createdReceiptId = result.receipt?.id ?? null;
        } else {
            await saveNewDocument(doc);
        }
    } catch (e: unknown) {
        console.error("Failed to save document", e);
        return { error: `Could not save: ${e instanceof Error ? e.message : 'Unknown error'}. Your changes are still in the form.` };
    }

    revalidatePath('/dashboard');
    revalidatePath('/admin');
    if (selectedJobId) {
        revalidatePath('/admin/jobs');
        revalidatePath(`/admin/jobs/${selectedJobId}`);
    }
    revalidatePath(`/admin/${type}s`);
    revalidatePath(`/${type}s`);
    revalidatePath(`/admin/${type}s/${doc.id}`);
    revalidatePath(`/${type}s/${doc.id}`);

    const documentPath = type === 'lead' ? `/admin/leads/${doc.id}` : `/admin/${type}s/${doc.id}`;
    let redirectTo = intent === 'save_and_send'
        // Land on the document with the send dialog open, wherever the editor came from.
        ? `${documentPath}?send=1`
        : redirectToInput && !['/admin', '/dashboard'].includes(redirectToInput)
            ? redirectToInput
            : documentPath;

    if (createdReceiptId) {
        const separator = redirectTo.includes('?') ? '&' : '?';
        redirectTo = `${redirectTo}${separator}recorded=1&receipt=${encodeURIComponent(createdReceiptId)}`;
    } else {
        const label = DOC_LABEL[type] ?? 'Document';
        await setFlash(
            intent === 'save_and_send' ? `${label} ${doc.id} is ready to send` : `${label} ${doc.id} ${documentId ? 'saved' : 'created'}`,
            'success',
            intent === 'save_and_send' ? 'Marked as sent. Choose how to get it to the client.' : undefined,
        );
    }

    redirect(redirectTo);
}

export async function createLeadAction(formData: FormData) {
    await requireAdminActionOrRedirect('/admin/leads/create');
    const name = (formData.get('name') as string)?.trim();
    if (!name) {
        throw new Error('Name is required');
    }
    const email = ((formData.get('email') as string) || '').trim();
    const phone = ((formData.get('phone') as string) || '').trim();
    const address = ((formData.get('address') as string) || '').trim();
    const notes = ((formData.get('notes') as string) || '').trim();
    const selectedJobId = ((formData.get('jobId') as string) || '').trim();
    const rawClientStage = ((formData.get('clientStage') as string) || 'lead').trim();
    const clientStage: 'lead' | 'potential_client' = rawClientStage === 'potential_client' ? 'potential_client' : 'lead';

    const number = await getNextNumber('lead');
    const customerId = email || crypto.randomUUID();

    const doc: DocumentData = {
        id: buildDocumentId('lead', number),
        number,
        type: 'lead',
        date: new Date().toISOString(),
        customer: {
            id: customerId,
            name,
            email: email || undefined,
            phone: phone || undefined,
            address: address || undefined,
            jobId: selectedJobId || undefined,
            clientStage,
        },
        jobId: selectedJobId || undefined,
        lineItems: [],
        subtotal: 0,
        total: 0,
        status: 'draft',
        notes: notes || undefined,
        tags: ['client', clientStage, 'manual'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };

    await saveNewDocument(doc);
    revalidatePath('/admin');
    revalidatePath('/admin/leads');
    revalidatePath(`/admin/leads/${doc.id}`);
    if (selectedJobId) {
        revalidatePath('/admin/jobs');
        revalidatePath(`/admin/jobs/${selectedJobId}`);
    }
    await setFlash(`${name} added`);
    redirect(`/admin/leads/${doc.id}`);
}

export async function signOutFromAdmin() {
    await signOut({ redirectTo: '/' });
}

export async function createJobAction(input: {
    name: string;
    description?: string;
    status?: string;
    clientId?: string;
    leadId?: string;
}) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false as const, error: gate.error };

    const name = input.name?.trim();
    if (!name) {
        return { success: false as const, error: 'Job name is required' };
    }
    try {
        const job = await createJob({
            name,
            description: input.description?.trim() || '',
            status: input.status || 'active',
            clientId: input.clientId || '',
            leadId: input.leadId || '',
        });
        revalidatePath('/admin');
        revalidatePath('/admin/jobs');
        return { success: true as const, job };
    } catch (error) {
        console.error('Failed to create job', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false as const, error: `Failed to create job: ${message}` };
    }
}

export async function getJobOptionsForForm(params?: { clientId?: string; leadId?: string }) {
    const gate = await requireAdminAction();
    if (!gate.ok) return [];
    return getJobOptions(params);
}

function initialDataPayments(formData: FormData): PaymentEntry[] {
    const raw = formData.get('paymentsJson');
    if (!raw || typeof raw !== 'string') return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((payment) => payment && typeof payment === 'object');
    } catch {
        return [];
    }
}

export async function updateLeadAction(input: {
    id: string;
    name: string;
    email?: string;
    phone?: string;
    address?: string;
    notes?: string;
    clientStage?: 'lead' | 'potential_client';
}): Promise<{ success: boolean; error?: string }> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const id = input.id?.trim();
    if (!id) {
        return { success: false, error: 'Lead id is required' };
    }
    const name = input.name?.trim();
    if (!name) {
        return { success: false, error: 'Name is required' };
    }
    try {
        const existing = await getDocumentById(id);
        if (!existing || existing.type !== 'lead') {
            return { success: false, error: 'Lead not found' };
        }
        const stage: 'lead' | 'potential_client' = input.clientStage === 'potential_client' ? 'potential_client' : 'lead';
        const tags = Array.from(new Set([
            ...existing.tags.filter((tag) => tag !== 'lead' && tag !== 'potential_client'),
            'client',
            stage,
        ]));
        const updated: DocumentData = {
            ...existing,
            customer: {
                ...existing.customer,
                name,
                email: input.email?.trim() || undefined,
                phone: input.phone?.trim() || undefined,
                address: input.address?.trim() || undefined,
                clientStage: stage,
            },
            notes: input.notes?.trim() || undefined,
            tags,
            updatedAt: new Date().toISOString(),
        };
        await saveNewDocument(updated);
        revalidatePath('/admin');
        revalidatePath('/admin/leads');
        revalidatePath(`/admin/leads/${id}`);
        return { success: true };
    } catch (error) {
        console.error('Failed to update lead', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: `Failed to update client: ${message}` };
    }
}

export async function deleteLeadAction(input: { id: string }): Promise<{ success: boolean; error?: string }> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const id = input.id?.trim();
    if (!id) {
        return { success: false, error: 'Lead id is required' };
    }
    try {
        const existing = await getDocumentById(id);
        if (!existing || existing.type !== 'lead') {
            return { success: false, error: 'Lead not found' };
        }
        await deleteDocument('lead', id);
        revalidatePath('/admin');
        revalidatePath('/admin/leads');
        return { success: true };
    } catch (error) {
        console.error('Failed to delete lead', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: `Failed to delete client: ${message}` };
    }
}

const DELETABLE_DOC_TYPES: DocumentType[] = ['invoice', 'estimate', 'quote', 'receipt'];

export async function deleteAdminDocumentAction(input: {
    id: string;
    redirectTo?: string;
}): Promise<{ success: boolean; error?: string }> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const id = input.id?.trim();
    if (!id) {
        return { success: false, error: 'Document id is required' };
    }

    let redirectTo: string | undefined;
    let deletedLabel = 'Document';
    try {
        const existing = await getDocumentById(id);
        if (!existing || !DELETABLE_DOC_TYPES.includes(existing.type)) {
            return { success: false, error: 'Document not found' };
        }

        await deleteDocument(existing.type, id);
        deletedLabel = `${DOC_LABEL[existing.type]} ${existing.id}`;

        const listPath = `/admin/${existing.type}s`;
        revalidatePath('/admin');
        revalidatePath(listPath);
        const jobId = existing.jobId || existing.customer?.jobId;
        if (jobId) {
            revalidatePath('/admin/jobs');
            revalidatePath(`/admin/jobs/${jobId}`);
        }

        const requested = input.redirectTo?.trim();
        if (requested && requested.startsWith('/admin') && !requested.startsWith('//')) {
            redirectTo = requested;
        }
    } catch (error) {
        console.error('Failed to delete document', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: `Failed to delete document: ${message}` };
    }

    if (redirectTo) {
        await setFlash(`${deletedLabel} deleted`);
        redirect(redirectTo);
    }
    return { success: true };
}

export async function submitQuoteRequest(formData: FormData) {
    const publicSite = await getPublicSite();
    if (!publicSite.enabled || !publicSite.quoteFormEnabled) {
        redirect('/?error=paused#quote');
    }

    // 1. Honeypot: silent drop so bots think the submission worked.
    const honeypot = ((formData.get(HONEYPOT_FIELD_NAME) as string) || '').trim();
    if (honeypot) {
        console.warn('[quote-spam] blocked: honeypot');
        redirect('/?submitted=true#quote');
    }

    // 2. Signed render-time token + minimum fill duration + single-use nonce.
    const tokenResult = verifyQuoteFormToken(formData.get(FORM_TOKEN_FIELD_NAME) as string | null);
    if (!tokenResult.ok) {
        if (tokenResult.reason === 'expired') {
            redirect('/?error=expired#quote');
        }
        console.warn(`[quote-spam] blocked: token_${tokenResult.reason}`);
        redirect('/?submitted=true#quote');
    }

    // 3. Per-IP sliding-window rate limit.
    const requestHeaders = await headers();
    const clientIp = extractClientIp(requestHeaders);
    const rateLimit = checkQuoteRateLimit(clientIp);
    if (!rateLimit.allowed) {
        console.warn(`[quote-spam] blocked: rate_limit_${rateLimit.reason} ip=${clientIp}`);
        redirect('/?submitted=true#quote');
    }

    const name = ((formData.get('name') as string) || '').trim();
    const email = ((formData.get('email') as string) || '').trim();
    const phone = ((formData.get('phone') as string) || '').trim();
    const service = ((formData.get('service') as string) || 'general').trim();
    const details = ((formData.get('details') as string) || '').trim();
    const date = ((formData.get('date') as string) || '').trim();

    const input = { name, email, phone, service, details, date };

    // 4. Input sanity & spam heuristics before any external API call or DB write.
    const contentCheck = validateQuoteInput(input);
    if (!contentCheck.ok) {
        if (contentCheck.kind === 'missing') {
            redirect('/?error=missing#quote');
        }
        if (contentCheck.kind === 'invalid') {
            redirect('/?error=invalid#quote');
        }
        console.warn(`[quote-spam] blocked: ${contentCheck.reason}`);
        redirect('/?submitted=true#quote');
    }

    // 5. Optional Cloudflare Turnstile verification (active when both keys are set).
    if (isTurnstileConfigured()) {
        const turnstileResult = await verifyTurnstileToken(
            formData.get(TURNSTILE_FIELD_NAME) as string | null,
            clientIp,
        );
        if (!turnstileResult.ok) {
            console.warn(`[quote-spam] blocked: ${turnstileResult.reason} ip=${clientIp}`);
            redirect('/?error=verification#quote');
        }
    }

    const serviceLabels = buildServiceLabelMap(publicSite);

    let clientId: string | undefined;
    if (isDatabaseConfigured()) {
        const saved = await upsertProspectFromQuoteRequest(input, serviceLabels);
        if (saved.ok) {
            clientId = saved.clientId;
            revalidatePath('/admin/clients');
            revalidatePath('/admin');
        } else {
            console.error('submitQuoteRequest: failed to save prospect', saved.error);
        }
    } else {
        console.error('submitQuoteRequest: DATABASE_URL not configured');
    }

    // Notify admin, and optionally send a confirmation email to the submitter (off by default
    // so fake/spam form submissions don't trigger outbound delivery failures).
    const [adminResult, confirmResult] = await Promise.all([
        sendQuoteRequestAdminEmail(input, clientId),
        publicSite.sendQuoteConfirmationEmail
            ? sendQuoteRequestConfirmationEmail(input)
            : Promise.resolve(null),
    ]);
    if (!adminResult.ok) {
        console.error('submitQuoteRequest: admin email failed', adminResult.error);
    }
    if (confirmResult && !confirmResult.ok) {
        console.error('submitQuoteRequest: confirmation email failed', confirmResult.error);
    }

    if (!clientId && isDatabaseConfigured()) {
        redirect('/?error=save#quote');
    }

    redirect('/?submitted=true#quote');
}

export async function updateWorkflowStatusAction(docId: string, workflowStatus: WorkflowStatus | undefined) {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const doc = await getDocumentById(docId);
    if (!doc || (doc.type !== 'estimate' && doc.type !== 'quote')) {
        return { success: false, error: 'Document not found or not an estimate/quote.' };
    }
    doc.workflowStatus = workflowStatus;
    doc.updatedAt = new Date().toISOString();
    await saveNewDocument(doc);
    revalidatePath('/admin/estimates');
    revalidatePath('/admin/quotes');
    revalidatePath(`/admin/estimates/${docId}`);
    revalidatePath(`/admin/quotes/${docId}`);
    return { success: true };
}

/** Admin selects the winning package and choice-group answers on an estimate/quote. */
export async function updateDocumentOptionSelectionAction(input: {
    documentId: string;
    packageId?: string | null;
    choices?: Record<string, string>;
}): Promise<{ success: true } | { success: false; error: string }> {
    const gate = await requireAdminAction();
    if (!gate.ok) return { success: false, error: gate.error };

    const documentId = input.documentId?.trim();
    if (!documentId) {
        return { success: false, error: 'Document is required.' };
    }

    try {
        const doc = await getDocumentById(documentId);
        if (!doc || (doc.type !== 'estimate' && doc.type !== 'quote')) {
            return { success: false, error: 'Document not found or not an estimate/quote.' };
        }
        if (!documentHasOptions(doc)) {
            return { success: false, error: 'This document has no packages or choice groups.' };
        }

        const optionSelection = sanitizeOptionSelection({
            packages: doc.packages,
            choiceGroups: doc.choiceGroups,
            optionSelection: buildOptionSelection({
                packageId: input.packageId,
                choices: input.choices,
                by: 'admin',
            }),
        });

        doc.optionSelection = optionSelection;
        const total = documentDisplayTotal(doc);
        doc.subtotal = total;
        doc.total = total;
        doc.updatedAt = new Date().toISOString();
        await saveNewDocument(doc);

        revalidatePath('/admin');
        revalidatePath(`/admin/${doc.type}s`);
        revalidatePath(`/admin/${doc.type}s/${doc.id}`);
        revalidatePath(`/d`);
        if (doc.shareToken) {
            revalidatePath(`/d/${doc.shareToken}`);
        }
        return { success: true };
    } catch (error) {
        console.error('Failed to update option selection', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        return { success: false, error: message };
    }
}
