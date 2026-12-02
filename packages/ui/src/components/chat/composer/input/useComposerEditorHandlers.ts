import type { useComposerMobileShell } from './useComposerMobileShell';
import type { useComposerLargePasteState } from './useComposerLargePasteState';
import type { useComposerEditorState } from './useComposerEditorState';
import type { useComposerEditorActions } from './useComposerEditorActions';
import { isIMECompositionEvent } from '@/lib/ime';
import { type ComposerSelection } from '../../composer/editor/ComposerEditor';
import type { createComposerKeyHandler } from './createComposerKeyHandler';
import { useStableHandler } from './useStableHandler';

type Dependencies = {
    editorActions: Pick<ReturnType<typeof useComposerEditorActions>, 'handleComposerChange' | 'updateAutocompleteOverlayPosition' | 'openModelShortcut'>;
    createComposerKeyHandler: Pick<ReturnType<typeof createComposerKeyHandler>, 'handleKeyDown'>;
    largePasteState: Pick<ReturnType<typeof useComposerLargePasteState>, 'largeTextPasteGesture'>;
    editorState: Pick<ReturnType<typeof useComposerEditorState>, 'cursorPosRef' | 'composerRef'>;
    mobileShell: Pick<ReturnType<typeof useComposerMobileShell>, 'mobileShell'>;
};

export function useComposerEditorHandlers({
    editorActions, createComposerKeyHandler, largePasteState, editorState, mobileShell: mobile,
}: Dependencies) {
    const { handleComposerChange, updateAutocompleteOverlayPosition, openModelShortcut } = editorActions;
    const { handleKeyDown } = createComposerKeyHandler;
    const { largeTextPasteGesture } = largePasteState;
    const { cursorPosRef, composerRef } = editorState;
    const { mobileShell } = mobile;

    const handleEditorChange = useStableHandler(handleComposerChange);

    const handleEditorKeyDown = useStableHandler((event: KeyboardEvent) => {
        if (event.key === 'Enter' && !isIMECompositionEvent(event) && openModelShortcut(composerRef.current?.getValue() ?? '')) {
            event.preventDefault();
            return true;
        }
        handleKeyDown(event);
        return event.defaultPrevented;
    });

    const handleEditorKeyUp = useStableHandler((event: KeyboardEvent) => largeTextPasteGesture.keyUp(event));

    const handleEditorSelectionChange = useStableHandler((selection: ComposerSelection) => {
        largeTextPasteGesture.invalidate();
        cursorPosRef.current = selection.start;
        updateAutocompleteOverlayPosition();
    });

    const handleEditorBlur = useStableHandler(() => {
        largeTextPasteGesture.invalidate();
        mobileShell.onEditorBlur();
    });

    return {
        handleEditorChange, handleEditorKeyDown, handleEditorKeyUp, handleEditorSelectionChange,
        handleEditorBlur,
    };
}
