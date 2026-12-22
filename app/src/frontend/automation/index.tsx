/**
 * The setup form Automation shows for "Honest Queue: check promise impact" (wave 2, J). One field:
 * the request, usually the smart value {{issue.key}}. It follows the Forge reference for Automation
 * actions: the form starts from the saved inputs (`context.extension.data.inputs`), sends them with
 * `view.submit`, and is disabled while Automation checks the rule (AUTOMATION_ACTION_VALIDATE_RULE_EVENT).
 */
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, ErrorMessage, Form, FormFooter, HelperMessage, Label, Stack, Text, Textfield, useForm, useProductContext } from '@forge/react';
import { events, view } from '@forge/bridge';

interface Inputs {
  requestKey: string;
}

/** A Jira key or a smart value; the action checks the key again when the rule runs. */
const LOOKS_RIGHT = /^(\{\{[^{}]+\}\}|[A-Za-z][A-Za-z0-9_]*-[1-9]\d*)$/;

const ImpactForm = ({ inputs, invalid, isValidating }: { inputs: Partial<Inputs>; invalid: boolean; isValidating: boolean }) => {
  const { handleSubmit, register, getFieldId, formState, trigger } = useForm<Inputs>({
    defaultValues: { requestKey: inputs.requestKey ?? '{{issue.key}}' },
  });
  useEffect(() => {
    if (invalid) void trigger();
  }, [invalid, trigger]);
  const field = register('requestKey', {
    required: { value: true, message: 'Give the request, for example {{issue.key}}.' },
    pattern: { value: LOOKS_RIGHT, message: 'Use a Jira key such as DESK-42, or a smart value such as {{issue.key}}.' },
    disabled: isValidating,
  });
  const error = formState.errors.requestKey?.message;
  return (
    <Form onSubmit={handleSubmit(async (data) => view.submit({ requestKey: data.requestKey.trim() }))}>
      <Stack space="space.150">
        <Text>Shows whose promised dates would slip if this request were taken now. It changes nothing.</Text>
        <Label labelFor={getFieldId('requestKey')}>Request</Label>
        <Textfield {...field} />
        {error ? <ErrorMessage>{String(error)}</ErrorMessage> : <HelperMessage>Usually {'{{issue.key}}'}, the request the rule is about.</HelperMessage>}
        <Text>
          Later steps can use {'{{impact.newlyLate}}'}, {'{{impact.safePlace}}'}, {'{{impact.rushFinish}}'} and {'{{impact.summary}}'}. They give counts and
          dates and name no other request.
        </Text>
      </Stack>
      <FormFooter>
        <Button type="submit" appearance="primary" isDisabled={isValidating}>
          Save
        </Button>
      </FormFooter>
    </Form>
  );
};

const App = () => {
  const context = useProductContext();
  const [isValidating, setIsValidating] = useState(false);
  useEffect(() => {
    const subscription = events.on('AUTOMATION_ACTION_VALIDATE_RULE_EVENT', (payload: { isValidating?: boolean }) => setIsValidating(payload?.isValidating === true));
    return () => {
      void subscription.then((sub) => sub.unsubscribe());
    };
  }, []);
  if (!context) return <Text>Loading…</Text>;
  const extension = (context.extension ?? {}) as { data?: { inputs?: Partial<Inputs> }; errors?: { invalidInputs?: Record<string, unknown> } };
  const invalid = Object.keys(extension.errors?.invalidInputs ?? {}).length > 0;
  return <ImpactForm inputs={extension.data?.inputs ?? {}} invalid={invalid} isValidating={isValidating} />;
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
