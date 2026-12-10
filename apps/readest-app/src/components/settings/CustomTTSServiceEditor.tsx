import React, { useState } from 'react';
import { PiSpinner } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useCustomTTSStore } from '@/store/customTTSStore';
import {
  MINIMAX_TTS_BASE_URLS,
  MINIMAX_TTS_MODELS,
  MINIMAX_TTS_VOICES,
  miniMaxSpeechEndpoint,
} from '@/services/tts/providers/miniMax';
import {
  isMiMoService,
  OpenAICompatibleSpeechProvider,
  speechEndpoint,
  usesOpenAIRealtime,
} from '@/services/tts/providers/openaiCompatible';
import { OPENAI_REALTIME_MODELS } from '@/services/tts/providers/openaiRealtime';
import {
  type CustomTTSService,
  DEFAULT_OFFLINE_DOWNLOAD_CONCURRENCY,
  MAX_OFFLINE_DOWNLOAD_CONCURRENCY,
  readOfflineDownloadConcurrency,
  readSynthesisLimit,
} from '@/types/customTTS';
import {
  BoxedList,
  SettingLabel,
  SettingsRow,
  SettingsSelect,
  SettingsSwitchRow,
} from './primitives';
import SubPageHeader from './SubPageHeader';

const BASE_URL_PRESETS = [
  'https://api.openai.com/v1',
  ...MINIMAX_TTS_BASE_URLS,
  'https://api.siliconflow.cn/v1',
  'http://127.0.0.1:8880/v1',
];

const MODEL_PRESETS = [
  ...OPENAI_REALTIME_MODELS,
  ...MINIMAX_TTS_MODELS,
  'gpt-4o-mini-tts',
  'tts-1',
  'tts-1-hd',
  'kokoro',
];

type Draft = Omit<CustomTTSService, 'id' | 'addedAt' | 'updatedAt'>;

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({
  id,
  label,
  children,
}) => (
  <div className='flex flex-col gap-2 py-3 pe-4'>
    <SettingLabel as='label' htmlFor={id}>
      {label}
    </SettingLabel>
    {children}
  </div>
);

interface CustomTTSServiceEditorProps {
  service?: CustomTTSService;
  onBack: () => void;
}

const CustomTTSServiceEditor: React.FC<CustomTTSServiceEditorProps> = ({ service, onBack }) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const [draft, setDraft] = useState<Draft>(
    service ?? { name: '', baseUrl: BASE_URL_PRESETS[0]!, model: MODEL_PRESETS[0]! },
  );
  const [rpmText, setRpmText] = useState(service?.requestsPerMinute?.toString() ?? '');
  const [maxCharactersText, setMaxCharactersText] = useState(
    service?.maxSynthesisCharacters?.toString() ?? '',
  );
  const [concurrencyText, setConcurrencyText] = useState(
    service?.offlineDownloadConcurrency?.toString() ?? '',
  );
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [voiceCount, setVoiceCount] = useState<number | null>(null);

  const requestsPerMinute = readSynthesisLimit(Number(rpmText));
  const maxSynthesisCharacters = readSynthesisLimit(Number(maxCharactersText));
  const offlineDownloadConcurrency = readOfflineDownloadConcurrency(Number(concurrencyText));
  const invalidConcurrency = !!concurrencyText && offlineDownloadConcurrency === undefined;
  const invalidLimits =
    (!!rpmText && requestsPerMinute === undefined) ||
    (!!maxCharactersText && maxSynthesisCharacters === undefined);
  const canSave =
    !!draft.name.trim() &&
    !!draft.baseUrl.trim() &&
    !!draft.model.trim() &&
    !invalidLimits &&
    !invalidConcurrency;
  const realtime = usesOpenAIRealtime(draft);
  const miniMax = !!miniMaxSpeechEndpoint(draft);

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError('');
    setVoiceCount(null);
  };

  const updateBaseUrl = (baseUrl: string) => {
    const model =
      !service && draft.model === OPENAI_REALTIME_MODELS[0] && miniMaxSpeechEndpoint({ baseUrl })
        ? MINIMAX_TTS_MODELS[0]
        : draft.model;
    update({ baseUrl, model });
  };

  const cleaned = (): Draft => ({
    ...draft,
    name: draft.name.trim(),
    baseUrl: draft.baseUrl.trim(),
    model: draft.model.trim(),
    requestsPerMinute,
    maxSynthesisCharacters,
    offlineDownloadConcurrency,
    instructions: draft.instructions?.trim() || undefined,
    // A cleared list stays '' rather than undefined, so it syncs.
    voices: draft.voices?.trim(),
  });

  // Lists the service's voices and speaks a short sample with the first one,
  // straight from this device.
  const handleTest = async () => {
    setTesting(true);
    setError('');
    setVoiceCount(null);
    const test: CustomTTSService = {
      ...cleaned(),
      id: service?.id ?? 'test',
      addedAt: 0,
      updatedAt: 0,
    };
    try {
      const provider = new OpenAICompatibleSpeechProvider(
        () => [test],
        async () => true,
      );
      const voices = await provider.getAllVoices();
      const { audio } = await provider.synthesize(
        {
          lang: 'en',
          text: _('Hello! This is how this voice sounds.'),
          voice: voices[0]!.id,
          pitch: 1,
        },
        new AbortController().signal,
      );
      setVoiceCount(voices.length);
      const isWav = new TextDecoder().decode(audio.slice(0, 4)) === 'RIFF';
      const url = URL.createObjectURL(
        new Blob([audio], { type: isWav ? 'audio/wav' : 'audio/mpeg' }),
      );
      const player = new Audio(url);
      player.onended = () => URL.revokeObjectURL(url);
      await player.play();
    } catch (err) {
      // The URL it tried, so a wrong base URL is easy to spot.
      const message = err instanceof Error ? err.message : String(err);
      try {
        setError(`${message}\n${speechEndpoint(test)}`);
      } catch {
        setError(message);
      }
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    const store = useCustomTTSStore.getState();
    if (service) store.updateService(service.id, cleaned());
    else store.addService(cleaned());
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const handleDelete = () => {
    if (!service) return;
    const store = useCustomTTSStore.getState();
    store.removeService(service.id);
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const inputClass = 'input input-sm eink-bordered w-full';

  return (
    <div className='my-4 w-full space-y-6'>
      <SubPageHeader
        parentLabel={_('Custom TTS Services')}
        currentLabel={service ? service.name : _('Add TTS Service')}
        description={_(
          'Use your own API key with a speech service such as OpenAI or MiniMax. Requests go directly from this device to the service.',
        )}
        onBack={onBack}
      />

      <BoxedList>
        <Field id='tts-name' label={_('Name')}>
          <input
            id='tts-name'
            type='text'
            className={inputClass}
            value={draft.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder='OpenAI'
          />
        </Field>
        <Field id='tts-base-url' label={_('Base URL')}>
          <input
            id='tts-base-url'
            type='text'
            className={inputClass}
            value={draft.baseUrl}
            onChange={(e) => updateBaseUrl(e.target.value)}
            list='custom-tts-base-urls'
            placeholder={BASE_URL_PRESETS[0]}
          />
          <datalist id='custom-tts-base-urls'>
            {BASE_URL_PRESETS.map((url) => (
              <option key={url} value={url} />
            ))}
          </datalist>
        </Field>
        <Field id='tts-api-key' label={_('API Key')}>
          <input
            id='tts-api-key'
            type='password'
            className={inputClass}
            value={draft.apiKey ?? ''}
            // A cleared key stays '' rather than undefined: it syncs, so
            // other devices drop it too.
            onChange={(e) => update({ apiKey: e.target.value })}
            placeholder={_('Optional for local servers')}
            autoComplete='off'
          />
        </Field>
        <Field id='tts-model' label={_('Model')}>
          <input
            id='tts-model'
            type='text'
            className={inputClass}
            value={draft.model}
            onChange={(e) => update({ model: e.target.value })}
            list='custom-tts-models'
            placeholder={MODEL_PRESETS[0]}
          />
          <datalist id='custom-tts-models'>
            {MODEL_PRESETS.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </Field>
        <Field id='tts-rpm' label={_('Synthesis requests per minute')}>
          <input
            id='tts-rpm'
            type='number'
            min={1}
            step={1}
            inputMode='numeric'
            className={inputClass}
            placeholder={_('Leave blank for no limit')}
            aria-invalid={!!rpmText && requestsPerMinute === undefined}
            value={rpmText}
            onChange={(e) => {
              setRpmText(e.target.value);
              update({});
            }}
          />
        </Field>
        <Field id='tts-max-characters' label={_('Maximum characters per synthesis request')}>
          <input
            id='tts-max-characters'
            type='number'
            min={1}
            step={1}
            inputMode='numeric'
            className={inputClass}
            placeholder={_('Leave blank for no limit')}
            aria-invalid={!!maxCharactersText && maxSynthesisCharacters === undefined}
            value={maxCharactersText}
            onChange={(e) => {
              setMaxCharactersText(e.target.value);
              update({});
            }}
          />
          {miniMax && (
            <p className='text-base-content/70 text-xs'>
              {_(
                'Setting a character limit enables MiniMax batch synthesis for offline downloads.',
              )}
            </p>
          )}
        </Field>
        <Field id='tts-offline-concurrency' label={_('Offline download concurrency')}>
          <input
            id='tts-offline-concurrency'
            type='number'
            min={1}
            max={MAX_OFFLINE_DOWNLOAD_CONCURRENCY}
            step={1}
            inputMode='numeric'
            className={inputClass}
            placeholder={_('Default: {{count}}', { count: DEFAULT_OFFLINE_DOWNLOAD_CONCURRENCY })}
            aria-invalid={invalidConcurrency}
            value={concurrencyText}
            onChange={(e) => {
              setConcurrencyText(e.target.value);
              update({});
            }}
          />
          {invalidConcurrency && (
            <p role='alert' className='text-error text-sm'>
              {_('Enter a whole number from 1 to {{max}}.', {
                max: MAX_OFFLINE_DOWNLOAD_CONCURRENCY,
              })}
            </p>
          )}
        </Field>
        {invalidLimits && (
          <p role='alert' className='text-error text-sm'>
            {_('Synthesis limits must be positive whole numbers.')}
          </p>
        )}
        <Field id='tts-voices' label={_('Voices')}>
          <input
            id='tts-voices'
            type='text'
            className={inputClass}
            value={draft.voices ?? ''}
            onChange={(e) => update({ voices: e.target.value })}
            placeholder={miniMax ? MINIMAX_TTS_VOICES.join(', ') : 'Kore, Puck, Zephyr'}
          />
        </Field>
        {!miniMax && (
          <Field id='tts-instructions' label={_('Instructions')}>
            <textarea
              id='tts-instructions'
              className='textarea textarea-sm eink-bordered w-full'
              rows={3}
              value={draft.instructions ?? ''}
              onChange={(e) => update({ instructions: e.target.value })}
              placeholder={_('Optional, for models that accept a speaking style')}
            />
          </Field>
        )}
        {!isMiMoService(draft) && !realtime && (
          <SettingsRow label={_('Format')}>
            <SettingsSelect
              value={draft.responseFormat ?? 'mp3'}
              onChange={(e) =>
                update({ responseFormat: e.target.value as CustomTTSService['responseFormat'] })
              }
              ariaLabel={_('Format')}
              options={[
                { value: 'mp3', label: 'MP3' },
                { value: 'wav', label: 'WAV' },
                { value: 'none', label: _('Default') },
              ]}
            />
          </SettingsRow>
        )}
        <SettingsSwitchRow
          label={_('Enabled')}
          checked={!draft.disabled}
          onChange={() => update({ disabled: !draft.disabled || undefined })}
        />
      </BoxedList>

      <div className='flex flex-col gap-3 px-4'>
        {realtime && (
          <p className='text-base-content/70 text-sm'>
            {_('OpenAI Realtime voices are AI-generated.')}
          </p>
        )}
        {error && <p className='text-error whitespace-pre-line break-words text-sm'>{error}</p>}
        {voiceCount !== null && (
          <p className='text-base-content/70 text-sm'>
            {_('{{count}} voices available', { count: voiceCount })}
          </p>
        )}
        <div className='flex justify-end gap-2'>
          <button
            type='button'
            className='btn btn-ghost btn-sm eink-bordered'
            onClick={handleTest}
            disabled={!canSave || testing}
          >
            {testing ? <PiSpinner className='size-4 animate-spin' /> : _('Test')}
          </button>
          <button
            type='button'
            className='btn btn-contrast btn-sm'
            onClick={handleSave}
            disabled={!canSave}
          >
            {_('Save')}
          </button>
        </div>
      </div>

      {service && (
        <BoxedList>
          <button
            type='button'
            className='text-error w-full py-3 text-start'
            onClick={handleDelete}
          >
            {_('Delete TTS Service')}
          </button>
        </BoxedList>
      )}
    </div>
  );
};

export default CustomTTSServiceEditor;
