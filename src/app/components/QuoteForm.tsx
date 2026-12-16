'use client';

import { useState } from "react";
import { Button, Card, Flex, Text, TextArea, TextField, Select } from "@radix-ui/themes";
import { useFormStatus } from "react-dom";
import { submitQuoteRequest } from "../actions";
import TurnstileWidget from "./TurnstileWidget";
import {
    FORM_TOKEN_FIELD_NAME,
    HONEYPOT_FIELD_NAME,
    TURNSTILE_FIELD_NAME,
    TURNSTILE_QUOTE_ACTION,
} from "@/lib/quote-form-fields";

export interface QuoteServiceOption {
    value: string;
    label: string;
}

function SubmitButton({ awaitingVerification }: { awaitingVerification: boolean }) {
    const { pending } = useFormStatus();
    return (
        <Button type="submit" size="3" disabled={pending || awaitingVerification}>
            {pending ? 'Submitting...' : awaitingVerification ? 'Verifying...' : 'Request Quote'}
        </Button>
    );
}

export default function QuoteForm({
    defaultService,
    services = [],
    formToken,
    turnstileSiteKey,
}: {
    defaultService?: string;
    services?: QuoteServiceOption[];
    formToken: string;
    turnstileSiteKey?: string | null;
}) {
    const [turnstileToken, setTurnstileToken] = useState('');
    const options: QuoteServiceOption[] = [
        ...services.filter((s) => s.value && s.label),
        { value: 'other', label: 'Other' },
    ];
    const selectedService = options.some((s) => s.value === defaultService)
        ? (defaultService as string)
        : options[0].value;

    const requiresTurnstile = Boolean(turnstileSiteKey);

    return (
        <Card size="3">
            <form action={submitQuoteRequest}>
                <input type="hidden" name={FORM_TOKEN_FIELD_NAME} value={formToken} />
                {requiresTurnstile ? (
                    <input type="hidden" name={TURNSTILE_FIELD_NAME} value={turnstileToken} />
                ) : null}

                {/* Off-screen honeypot field: invisible to humans, autofilled by spam bots. */}
                <div
                    aria-hidden="true"
                    style={{
                        position: 'absolute',
                        left: '-9999px',
                        width: 1,
                        height: 1,
                        overflow: 'hidden',
                        opacity: 0,
                        pointerEvents: 'none',
                    }}
                >
                    <label htmlFor="quote-company-website">Company Website</label>
                    <input
                        id="quote-company-website"
                        name={HONEYPOT_FIELD_NAME}
                        type="text"
                        tabIndex={-1}
                        autoComplete="off"
                    />
                </div>

                <Flex direction="column" gap="4">
                    <Text size="4" weight="bold">Request a Quote</Text>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Your Name</Text>
                        <TextField.Root name="name" placeholder="John Doe" maxLength={120} required />
                    </Flex>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Email Address</Text>
                        <TextField.Root name="email" type="email" autoComplete="email" placeholder="john@example.com" maxLength={254} required />
                    </Flex>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Phone Number</Text>
                        <TextField.Root
                            name="phone"
                            type="tel"
                            inputMode="tel"
                            autoComplete="tel"
                            placeholder="(555) 555-0123"
                            maxLength={30}
                            required
                        />
                    </Flex>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Service Needed</Text>
                        <Select.Root name="service" defaultValue={selectedService}>
                            <Select.Trigger />
                            <Select.Content>
                                {options.map((option) => (
                                    <Select.Item key={option.value} value={option.value}>
                                        {option.label}
                                    </Select.Item>
                                ))}
                            </Select.Content>
                        </Select.Root>
                    </Flex>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Preferred Schedule (Optional)</Text>
                        <TextField.Root name="date" placeholder="e.g. Next week, or specific date" maxLength={120} />
                    </Flex>

                    <Flex direction="column" gap="2">
                        <Text as="label" size="2" weight="bold">Project Details</Text>
                        <TextArea name="details" placeholder="Describe your project..." maxLength={5000} required style={{ minHeight: 120 }} />
                    </Flex>

                    {turnstileSiteKey ? (
                        <TurnstileWidget
                            siteKey={turnstileSiteKey}
                            action={TURNSTILE_QUOTE_ACTION}
                            onToken={setTurnstileToken}
                        />
                    ) : null}

                    <SubmitButton awaitingVerification={requiresTurnstile && !turnstileToken} />
                    <Text size="1" color="gray">
                        We use your contact details only to respond to this request.
                    </Text>
                </Flex>
            </form>
        </Card>
    );
}
