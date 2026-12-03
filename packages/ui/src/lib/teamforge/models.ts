type ModelSelection = { providerId: string; modelId: string; variant?: string | null };
type ModelResolution = { text: string; model: ModelSelection; modelChosen: boolean }
    | { error: 'unavailable' | 'ambiguous'; tag: string };
type Catalog = readonly { id: string; models: readonly { id: string; name?: string }[] }[];

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, '-');
const matches = (value: string, tag: string) => value === tag || value.startsWith(`${tag}-`) || value.startsWith(`${tag}.`);

export function modelTag(text: string, providers: Catalog, agents: readonly { name: string }[]): string | null {
    const tag = /^\s*@([a-z0-9._-]+(?:\/[a-z0-9/._:-]+)?)(?=\s|$)/i.exec(text)?.[1];
    if (!tag || /^(agents|build|plan)$/i.test(tag) || agents.some(agent => agent.name.toLowerCase() === tag.toLowerCase())) return null;
    if (/^(agent|(?:claude|gpt|gemini|glm)(?:[.-].*)?)$/i.test(tag) || tag.includes('/')) return tag;
    return providers.some(provider => provider.models.some(model =>
        [model.id, model.id.split('/').at(-1) ?? model.id, model.name ?? ''].some(value => matches(normalize(value), normalize(tag))))) ? tag : null;
}

export function resolveTeamModel(text: string, selected: ModelSelection, providers: Catalog, agents: readonly { name: string }[] = []): ModelResolution {
    const tag = modelTag(text, providers, agents);
    if (!tag) return { text, model: selected, modelChosen: true };
    const stripped = text.replace(/^\s*@\S+\s*/, '');
    if (tag.toLowerCase() === 'agent') return { text: stripped, model: selected, modelChosen: true };
    const key = normalize(tag);
    const candidates = providers.flatMap(provider => provider.models.map(model => ({
        providerId: provider.id, modelId: model.id,
        exact: [normalize(`${provider.id}/${model.id}`), normalize(model.id), normalize(model.id.split('/').at(-1) ?? model.id), normalize(model.name ?? '')],
    })));
    const qualified = candidates.filter(model => normalize(`${model.providerId}/${model.modelId}`) === key);
    const exact = candidates.filter(model => model.exact.includes(key));
    const available = qualified.length ? qualified : exact.length ? exact : key.includes('/') ? [] : candidates.filter(model => model.exact.some(value => matches(value, key)));
    const chosen = available.find(model => model.providerId === selected.providerId && model.modelId === selected.modelId)
        ?? (available.length === 1 ? available[0] : undefined);
    if (!chosen) return { error: available.length ? 'ambiguous' : 'unavailable', tag };
    const model = chosen.providerId === selected.providerId && chosen.modelId === selected.modelId
        ? selected : { providerId: chosen.providerId, modelId: chosen.modelId };
    return { text: stripped, model, modelChosen: true };
}
