function result = getExternalSymbolHelp (qualifiedName, resolvedFsPath, targetKind)
    % GETEXTERNALSYMBOLHELP Retrieves bounded, markup-sanitized MATLAB help and
    % resolution metadata for an external/built-in MATLAB target while preserving
    % exact MATLAB warning state across all exit paths.

    % Copyright 2026 The MathWorks, Inc.

    MAX_HELP_CHARS = 4096;

    if nargin < 1 || (~ischar(qualifiedName) && ~(isstring(qualifiedName) && isscalar(qualifiedName)))
        result = makeNotFound('');
        return;
    end
    nameChar = strtrim(char(string(qualifiedName)));
    if isempty(nameChar)
        result = makeNotFound('');
        return;
    end

    fsPathChar = '';
    if nargin >= 2 && (ischar(resolvedFsPath) || (isstring(resolvedFsPath) && isscalar(resolvedFsPath)))
        fsPathChar = strtrim(char(string(resolvedFsPath)));
    end

    kindChar = 'unknown';
    if nargin >= 3 && (ischar(targetKind) || (isstring(targetKind) && isscalar(targetKind)))
        kindCandidate = strtrim(char(string(targetKind)));
        if ~isempty(kindCandidate)
            kindChar = lower(kindCandidate);
        end
    end

    % Capture complete warning state BEFORE mutating warnings so cleanup restores identically
    origWarnState = warning;
    cleanupWarn = onCleanup(@() warning(origWarnState)); %#ok<NASGU>
    warning('off', 'all');

    try
        isSubMember = any(strcmp(kindChar, {'method', 'property', 'event'}));
        hasExistingFile = ~isempty(fsPathChar) && isfile(fsPathChar);

        whichOut = '';
        rawHelp = '';
        effectivePath = '';

        if hasExistingFile && ~isSubMember
            % Query the exact resolved file path so shadowed names cannot return documentation
            % for a different file on the MATLAB path, while avoiding MATLAB `help(path)`'s
            % space-splitting fallback banner on Windows paths like `C:\Program Files\...`.
            effectivePath = fsPathChar;
            whichOut = strtrim(which(nameChar));
            whichPath = extractFilesystemPathFromWhich(whichOut);
            if ~isempty(whichPath) && strcmp(normalizePathForCompare(fsPathChar), normalizePathForCompare(whichPath))
                rawHelp = help(nameChar);
            elseif ~contains(fsPathChar, ' ')
                rawHelp = help(fsPathChar);
            else
                rawHelp = readHelpBlockFromMatlabFile(fsPathChar);
            end
        else
            whichOut = strtrim(which(nameChar));
            effectivePath = extractFilesystemPathFromWhich(whichOut);
            if isempty(effectivePath) && contains(nameChar, '.')
                slashCandidate = toLastSegmentSlashForm(nameChar);
                if ~isempty(slashCandidate)
                    slashWhich = strtrim(which(slashCandidate));
                    if ~isempty(slashWhich)
                        whichOut = slashWhich;
                        effectivePath = extractFilesystemPathFromWhich(slashWhich);
                    end
                end
            end

            % If an authoritative resolvedFsPath was supplied for a class member, authenticate
            % exact file identity or a validated @ClassName classdef/member pair (checking the
            % owner class path when `which('Class.Prop')` is empty on properties/events), and
            % fail closed on any mismatch.
            isTargetAuthenticated = true;
            if hasExistingFile
                authPath = effectivePath;
                if isempty(authPath)
                    ownerPrefix = extractOwnerPrefix(nameChar);
                    if ~isempty(ownerPrefix)
                        authPath = extractFilesystemPathFromWhich(strtrim(which(ownerPrefix)));
                    end
                end
                isTargetAuthenticated = ~isempty(authPath) && ...
                    pathsReferToSameTargetOrClassFolder(fsPathChar, authPath, nameChar);
            end

            if ~isTargetAuthenticated
                rawHelp = '';
                effectivePath = fsPathChar;
            else
                if isempty(effectivePath) && hasExistingFile
                    effectivePath = fsPathChar;
                end
                rawHelp = queryMemberOrSymbolHelp(nameChar);
            end
        end

        cleanedHelp = sanitizeHelpText(rawHelp, nameChar);
        isNotFoundWhich = isempty(whichOut) || endsWith(lower(whichOut), ' not found.') || strcmpi(whichOut, [lower(nameChar) ' not found.']);

        if isempty(cleanedHelp) && ~hasExistingFile && isNotFoundWhich
            result = makeNotFound(nameChar);
            return;
        end

        [boundedHelp, wasTruncated] = truncateUtf16Safe(cleanedHelp, MAX_HELP_CHARS);

        result = struct( ...
            'status', 'ok', ...
            'name', nameChar, ...
            'helpText', boundedHelp, ...
            'resolvedPath', effectivePath, ...
            'whichDescription', whichOut, ...
            'truncated', logical(wasTruncated) ...
        );
    catch ME
        result = struct( ...
            'status', 'error', ...
            'name', nameChar, ...
            'errorInfo', char(ME.message) ...
        );
    end
end

function result = makeNotFound (nameChar)
    result = struct( ...
        'status', 'not_found', ...
        'name', nameChar ...
    );
end

function rawHelp = queryMemberOrSymbolHelp (nameChar)
    rawHelp = help(nameChar);
    if isempty(strtrim(rawHelp))
        slashForm = toLastSegmentSlashForm(nameChar);
        if ~isempty(slashForm)
            rawHelp = help(slashForm);
        end
    end
end

function slashForm = toLastSegmentSlashForm (nameChar)
    slashForm = '';
    if contains(nameChar, '.') && ~contains(nameChar, '/')
        lastDot = find(nameChar == '.', 1, 'last');
        if lastDot > 1 && lastDot < numel(nameChar)
            slashForm = [nameChar(1:lastDot - 1) '/' nameChar(lastDot + 1:end)];
        end
    end
end

function ownerPrefix = extractOwnerPrefix (nameChar)
    ownerPrefix = '';
    sepIdx = max([find(nameChar == '.', 1, 'last'), find(nameChar == '/', 1, 'last')]);
    if ~isempty(sepIdx) && sepIdx > 1
        ownerPrefix = nameChar(1:sepIdx - 1);
    end
end

function memberLeaf = extractMemberLeaf (nameChar)
    sepIdx = max([find(nameChar == '.', 1, 'last'), find(nameChar == '/', 1, 'last')]);
    if ~isempty(sepIdx) && sepIdx < numel(nameChar)
        memberLeaf = nameChar(sepIdx + 1:end);
    else
        memberLeaf = nameChar;
    end
end

function fsPath = extractFilesystemPathFromWhich (whichOut)
    fsPath = '';
    if isempty(whichOut)
        return;
    end
    lowerOut = lower(whichOut);
    if startsWith(lowerOut, 'built-in') || endsWith(lowerOut, ' not found.') || contains(lowerOut, ' is a variable')
        parenOpen = find(whichOut == '(', 1, 'first');
        parenClose = find(whichOut == ')', 1, 'last');
        if ~isempty(parenOpen) && ~isempty(parenClose) && parenClose > parenOpen + 1
            candidate = strtrim(whichOut(parenOpen + 1:parenClose - 1));
            if isfile(candidate) || isfolder(candidate)
                fsPath = candidate;
            end
        end
        return;
    end

    % Strip trailing `  % ClassName method` comment suffix emitted by `which Class.method`
    pctIdx = regexp(whichOut, '\s+%\s', 'once');
    candidate = whichOut;
    if ~isempty(pctIdx)
        candidate = strtrim(whichOut(1:pctIdx(1) - 1));
    end
    if isfile(candidate)
        fsPath = candidate;
    end
end

function same = pathsReferToSameTargetOrClassFolder (pathA, pathB, queriedName)
    normA = normalizePathForCompare(pathA);
    normB = normalizePathForCompare(pathB);
    if strcmp(normA, normB)
        same = true;
        return;
    end

    % Only treat distinct files in the same parent folder as equivalent when BOTH live directly
    % inside the same `@ClassName` class folder AND their file stems belong to that class
    % (`ClassName`) or the queried member leaf (`memberName`). Generic same-directory files fail closed.
    [rawDirA, stemA, extA] = fileparts(char(pathA));
    [rawDirB, stemB, extB] = fileparts(char(pathB));
    dirA = normalizePathForCompare(rawDirA);
    dirB = normalizePathForCompare(rawDirB);
    if ~strcmp(dirA, dirB)
        same = false;
        return;
    end

    [~, parentFolderName, parentFolderExt] = fileparts(rawDirA);
    parentLeaf = [parentFolderName parentFolderExt];
    if numel(parentLeaf) <= 1 || parentLeaf(1) ~= '@'
        same = false;
        return;
    end

    validExts = {'.m', '.p'};
    if ~any(strcmpi(extA, validExts)) || ~any(strcmpi(extB, validExts))
        same = false;
        return;
    end

    classShortName = parentLeaf(2:end);
    memberShortName = extractMemberLeaf(queriedName);
    allowedStems = {classShortName, memberShortName};
    if ispc
        same = any(strcmpi(stemA, allowedStems)) && any(strcmpi(stemB, allowedStems));
    else
        same = any(strcmp(stemA, allowedStems)) && any(strcmp(stemB, allowedStems));
    end
end

function normPath = normalizePathForCompare (p)
    normPath = strrep(char(p), '\', '/');
    if ispc
        normPath = lower(normPath);
    end
end

function cleaned = sanitizeHelpText (rawHelp, queriedName)
    cleaned = '';
    if isempty(rawHelp)
        return;
    end

    txt = strrep(char(rawHelp), sprintf('\r\n'), newline);
    txt = strrep(txt, sprintf('\r'), newline);

    % Reject MATLAB's "--- help for X --- / X not found." prose
    trimmedAll = strtrim(txt);
    if isempty(trimmedAll)
        return;
    end
    lowerAll = lower(trimmedAll);
    lowerName = lower(strtrim(queriedName));
    if strcmp(lowerAll, [lowerName ' not found.']) || ...
            endsWith(lowerAll, [newline lowerName ' not found.']) || ...
            startsWith(lowerAll, [lowerName ' not found.'])
        return;
    end

    % Whitelist recognized MathWorks help HTML tags while preserving `<` / `>` comparisons in code.
    % (In MATLAB regexes `\b` is backspace 0x08 rather than word boundary; use explicit tag boundaries
    % and two passes so nested `<a><strong>...</strong></a>` unwraps cleanly.)
    for pass = 1:2
        txt = regexprep(txt, '<a(?:\s[^>]*)?>(.*?)</a>', '$1', 'ignorecase');
        txt = regexprep(txt, '<(strong|b|code|em|i)(?:\s[^>]*)?>(.*?)</\1>', '$2', 'ignorecase');
    end
    txt = strrep(txt, '&lt;', '<');
    txt = strrep(txt, '&gt;', '>');
    txt = strrep(txt, '&quot;', '"');
    txt = strrep(txt, '&apos;', '''');
    txt = strrep(txt, '&amp;', '&');

    % Line-anchored removal of trailing Doc Center / See also / Overloaded methods footers
    rawLines = strsplit(txt, newline, 'CollapseDelimiters', false);
    keepEnd = numel(rawLines);
    inFooter = false;
    footerStart = keepEnd + 1;

    for idx = 1:numel(rawLines)
        tLine = strtrim(rawLines{idx});
        if ~inFooter
            if ~isempty(regexp(tLine, '^(Reference page in Doc Center|Reference page for |Documentation for |See also(?:\s|$|:)|Overloaded methods:|Folders named(?:\s|$|:))', 'once'))
                inFooter = true;
                footerStart = idx;
            end
        end
    end
    if inFooter
        keepEnd = footerStart - 1;
    end

    if keepEnd < 1
        keptLines = {};
    else
        keptLines = rawLines(1:keepEnd);
    end

    % Strip trailing whitespace on each line and trim leading/trailing blank lines
    for idx = 1:numel(keptLines)
        keptLines{idx} = regexprep(keptLines{idx}, '[ \t]+$', '');
    end
    joined = strjoin(keptLines, newline);
    cleaned = stripBlankEdges(joined);
end

function out = stripBlankEdges (txt)
    out = regexprep(txt, '^\s*\n+', '');
    out = regexprep(out, '\s+$', '');
end

function helpTxt = readHelpBlockFromMatlabFile (fsPathChar)
    % Direct file-level `%` / `%{ %}` help reader used when `fsPathChar` is shadowed AND contains
    % spaces (where MATLAB's built-in `help(fullPath)` splits on spaces). Prefers contiguous
    % post-header help below `function`/`classdef` (across `...` continuations), falls back to
    % contiguous pre-declaration help immediately above the header, and supports scripts, atomic
    % nested `%{ ... %}` blocks, and `Copyright` termination.
    helpTxt = '';
    if ~isfile(fsPathChar) || ~endsWith(lower(fsPathChar), '.m')
        return;
    end
    rawSrc = readUtf8FileWithoutBom(fsPathChar);
    src = strrep(rawSrc, sprintf('\r\n'), newline);
    src = strrep(src, sprintf('\r'), newline);
    lines = strsplit(src, newline, 'CollapseDelimiters', false);
    nLines = numel(lines);

    % 1. Pre-compute top-level `%{ ... %}` block comment intervals (closeLine <-> openLine)
    openToClose = containers.Map('KeyType', 'double', 'ValueType', 'double');
    closeToOpen = containers.Map('KeyType', 'double', 'ValueType', 'double');
    idx = 1;
    while idx <= nLines
        if getBlockMarkerKind(lines{idx}) == 1
            depth = 1;
            closeIdx = nLines;
            scan = idx + 1;
            while scan <= nLines && depth > 0
                mk = getBlockMarkerKind(lines{scan});
                depth = depth + mk;
                if depth == 0
                    closeIdx = scan;
                    break;
                end
                scan = scan + 1;
            end
            openToClose(idx) = closeIdx;
            closeToOpen(closeIdx) = idx;
            idx = closeIdx + 1;
        else
            idx = idx + 1;
        end
    end

    % 2. Find first executable line outside leading comments/blank lines
    declStartIdx = 0;
    declEndIdx = 0;
    hasDeclHeader = false;
    idx = 1;
    while idx <= nLines
        if isKey(openToClose, idx)
            idx = openToClose(idx) + 1;
            continue;
        end
        trimmed = strtrim(lines{idx});
        if isempty(trimmed) || startsWith(trimmed, '%')
            idx = idx + 1;
            continue;
        end
        if ~isempty(regexp(trimmed, '^(function|classdef)(?:\s|\(|\[|$)', 'once'))
            hasDeclHeader = true;
            declStartIdx = idx;
            declEndIdx = idx;
            awaitingContinuation = lineHasTrailingContinuation(lines{idx});
            scanHdr = idx + 1;
            while awaitingContinuation && scanHdr <= nLines
                if isKey(openToClose, scanHdr)
                    closeHdr = openToClose(scanHdr);
                    declEndIdx = closeHdr;
                    scanHdr = closeHdr + 1;
                    continue;
                end
                hdrTrimmed = strtrim(lines{scanHdr});
                if isempty(hdrTrimmed) || (startsWith(hdrTrimmed, '%') && getBlockMarkerKind(lines{scanHdr}) == 0)
                    declEndIdx = scanHdr;
                    scanHdr = scanHdr + 1;
                    continue;
                end
                declEndIdx = scanHdr;
                awaitingContinuation = lineHasTrailingContinuation(lines{scanHdr});
                scanHdr = scanHdr + 1;
            end
        end
        break;
    end

    if hasDeclHeader
        % Prefer post-header help starting immediately on declEndIdx + 1 (never skipping blank lines)
        helpTxt = extractForwardContiguousHelp(lines, declEndIdx + 1, nLines, openToClose);
        if isempty(strtrim(helpTxt)) && declStartIdx > 1
            preStart = findContiguousPreDeclStart(lines, declStartIdx - 1, closeToOpen);
            if preStart > 0
                helpTxt = extractForwardContiguousHelp(lines, preStart, declStartIdx - 1, openToClose);
            end
        end
    else
        % Script file: extract leading contiguous help from the first non-blank line
        firstNonBlank = 0;
        for k = 1:nLines
            if ~isempty(strtrim(lines{k}))
                firstNonBlank = k;
                break;
            end
        end
        if firstNonBlank > 0
            helpTxt = extractForwardContiguousHelp(lines, firstNonBlank, nLines, openToClose);
        end
    end
end

function kind = getBlockMarkerKind (ln)
    t = regexprep(ln, '^[ \t]+|[ \t]+$', '');
    if strcmp(t, ['%' '{'])
        kind = 1;
    elseif strcmp(t, ['%' '}'])
        kind = -1;
    else
        kind = 0;
    end
end

function tf = isCopyrightCommentLine (trimmedLine, allowWithoutPercent)
    if allowWithoutPercent
        tf = ~isempty(regexp(trimmedLine, '^%?\s*Copyright(?:\s|$)', 'ignorecase', 'once'));
    else
        tf = ~isempty(regexp(trimmedLine, '^%\s*Copyright(?:\s|$)', 'ignorecase', 'once'));
    end
end

function tf = lineHasTrailingContinuation (ln)
    % Quote-aware scan for `...` outside string/char literals and before `%` line comments
    inSingle = false;
    inDouble = false;
    k = 1;
    n = numel(ln);
    codePartEnd = n;
    while k <= n
        ch = ln(k);
        if inSingle
            if ch == ''''
                if k < n && ln(k + 1) == ''''
                    k = k + 2;
                    continue;
                end
                inSingle = false;
            end
            k = k + 1;
            continue;
        elseif inDouble
            if ch == '"'
                if k < n && ln(k + 1) == '"'
                    k = k + 2;
                    continue;
                end
                inDouble = false;
            end
            k = k + 1;
            continue;
        end
        if ch == '%'
            codePartEnd = k - 1;
            break;
        elseif ch == '"'
            inDouble = true;
        elseif ch == ''''
            % Check transpose vs char literal
            prevCode = '';
            if k > 1
                prevCode = ln(k - 1);
            end
            if isempty(prevCode) || isempty(regexp(prevCode, '[A-Za-z0-9_\)\]\}\.]', 'once'))
                inSingle = true;
            end
        elseif ch == '.' && k + 2 <= n && ln(k + 1) == '.' && ln(k + 2) == '.'
            tf = true;
            return;
        end
        k = k + 1;
    end
    trimmedCode = strtrim(ln(1:codePartEnd));
    tf = endsWith(trimmedCode, '...');
end

function preStart = findContiguousPreDeclStart (lines, maxIdx, closeToOpen)
    preStart = 0;
    idx = maxIdx;
    while idx >= 1
        if isKey(closeToOpen, idx)
            openIdx = closeToOpen(idx);
            preStart = openIdx;
            idx = openIdx - 1;
            continue;
        end
        trimmed = strtrim(lines{idx});
        if isempty(trimmed) || ~startsWith(trimmed, '%') || startsWith(trimmed, '%%') || getBlockMarkerKind(lines{idx}) ~= 0
            break;
        end
        preStart = idx;
        idx = idx - 1;
    end
end

function helpTxt = extractForwardContiguousHelp (lines, startIdx, maxIdx, openToClose)
    helpTxt = '';
    if startIdx < 1 || startIdx > maxIdx
        return;
    end
    collected = {};
    idx = startIdx;
    while idx <= maxIdx
        if isKey(openToClose, idx)
            closeIdx = min(openToClose(idx), maxIdx);
            hitCopyright = false;
            for bIdx = (idx + 1):(closeIdx - 1)
                bLine = lines{bIdx};
                if getBlockMarkerKind(bLine) ~= 0
                    continue;
                end
                if isCopyrightCommentLine(strtrim(bLine), true)
                    hitCopyright = true;
                    break;
                end
                collected{end + 1} = regexprep(bLine, '^[ \t]?', ''); %#ok<AGROW>
            end
            if hitCopyright
                break;
            end
            idx = closeIdx + 1;
            continue;
        end
        trimmed = strtrim(lines{idx});
        if startsWith(trimmed, '%') && ~startsWith(trimmed, '%%') && getBlockMarkerKind(lines{idx}) == 0
            if isCopyrightCommentLine(trimmed, false)
                break;
            end
            collected{end + 1} = regexprep(trimmed, '^%\s?', ''); %#ok<AGROW>
            idx = idx + 1;
        else
            break;
        end
    end
    if ~isempty(collected)
        helpTxt = strjoin(collected, newline);
    end
end

function [bounded, wasTruncated] = truncateUtf16Safe (txt, maxUnits)
    if numel(txt) <= maxUnits
        bounded = txt;
        wasTruncated = false;
        return;
    end
    wasTruncated = true;
    cut = maxUnits;
    if cut > 0
        chCode = double(txt(cut));
        if chCode >= hex2dec('D800') && chCode <= hex2dec('DBFF')
            cut = cut - 1;
        end
    end
    slice = txt(1:cut);
    nlIdx = find(slice == newline, 1, 'last');
    if ~isempty(nlIdx) && nlIdx >= floor(cut * 0.7)
        slice = slice(1:nlIdx - 1);
    end
    bounded = regexprep(slice, '[ \t]+$', '');
end

function txt = readUtf8FileWithoutBom (fsPathChar)
    txt = '';
    fid = fopen(fsPathChar, 'r');
    if fid < 0
        return;
    end
    cleanupFid = onCleanup(@() fclose(fid)); %#ok<NASGU>
    rawBytes = fread(fid, '*uint8');
    if isempty(rawBytes)
        return;
    end
    txt = native2unicode(rawBytes', 'UTF-8');
    if ~isempty(txt) && double(txt(1)) == 65279
        txt = txt(2:end);
    end
end
