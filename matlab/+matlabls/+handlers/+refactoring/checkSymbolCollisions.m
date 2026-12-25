function result = checkSymbolCollisions (candidates, contextDirs)
    % CHECKSYMBOLCOLLISIONS Runs serialized which(candidate, '-all'),
    % exist(candidate, 'builtin'), and loaded-Simulink checks for one or more
    % candidate MATLAB symbol names, optionally relative to per-candidate context
    % directories (preserving MATLAB's current working directory via onCleanup).

    % Copyright 2026 The MathWorks, Inc.

    try
        candList = normalizeCellStr(candidates);
        if nargin < 2 || isempty(contextDirs)
            dirList = repmat({''}, 1, numel(candList));
        else
            dirList = normalizeCellStr(contextDirs);
            if numel(dirList) == 1 && numel(candList) > 1
                dirList = repmat(dirList, 1, numel(candList));
            elseif numel(dirList) ~= numel(candList)
                error('matlabls:checkSymbolCollisions:LengthMismatch', ...
                    'candidates and contextDirs must have the same length.');
            end
        end

        hasBdIsLoaded = (exist('bdIsLoaded', 'file') > 0) || (exist('bdIsLoaded', 'builtin') > 0);
        origDir = pwd();
        cleanupObj = onCleanup(@() restorePwdSafely(origDir));

        probes = cell(1, numel(candList));
        currentDir = origDir;
        for k = 1:numel(candList)
            cand = strtrim(candList{k});
            targetDir = strtrim(dirList{k});
            if isempty(cand)
                probes{k} = struct( ...
                    'candidate', cand, ...
                    'contextDir', targetDir, ...
                    'entries', {{}}, ...
                    'isBuiltin', false, ...
                    'hasLoadedSimulinkModel', false, ...
                    'existCode', 0, ...
                    'errorInfo', '' ...
                );
                continue;
            end

            try
                if ~isempty(targetDir)
                    if ~isfolder(targetDir)
                        error('matlabls:checkSymbolCollisions:MissingTargetDir', ...
                            'Target context directory does not exist: %s', targetDir);
                    end
                    if ~strcmp(currentDir, targetDir)
                        cd(targetDir);
                        currentDir = pwd();
                    end
                elseif ~strcmp(currentDir, origDir)
                    cd(origDir);
                    currentDir = pwd();
                end

                [rawWhich, existCode] = matlabls.handlers.refactoring.probeSingleSymbolCollision(cand);
                entries = normalizeWhichOutput(rawWhich);
                if strcmp(cand, 'matlabls__probeCand__') || strcmp(cand, 'matlabls__whichRaw__') || strcmp(cand, 'matlabls__existCode__')
                    entries = entries(~strcmp(entries, 'variable'));
                    existCode = double(exist(cand, 'file'));
                    if existCode == 0
                        existCode = double(exist(cand, 'builtin'));
                    end
                    if existCode == 0
                        existCode = double(exist(cand, 'class'));
                    end
                end
                isBuiltin = (exist(cand, 'builtin') == 5);

                hasSimulink = false;
                if hasBdIsLoaded && ~contains(cand, '.')
                    try
                        hasSimulink = logical(bdIsLoaded(cand));
                    catch
                        hasSimulink = false;
                    end
                end
                if ~hasSimulink && ~isempty(entries)
                    for eIdx = 1:numel(entries)
                        entryStr = entries{eIdx};
                        if ~isempty(regexp(entryStr, '%[^\n]*\<Simulink\>[^\n]*\<loaded\>', 'once', 'ignorecase'))
                            hasSimulink = true;
                            break;
                        end
                    end
                end

                probes{k} = struct( ...
                    'candidate', cand, ...
                    'contextDir', targetDir, ...
                    'entries', {entries}, ...
                    'isBuiltin', logical(isBuiltin), ...
                    'hasLoadedSimulinkModel', logical(hasSimulink), ...
                    'existCode', existCode, ...
                    'errorInfo', '' ...
                );
            catch innerME
                probes{k} = struct( ...
                    'candidate', cand, ...
                    'contextDir', targetDir, ...
                    'entries', {{}}, ...
                    'isBuiltin', false, ...
                    'hasLoadedSimulinkModel', false, ...
                    'existCode', 0, ...
                    'errorInfo', char(innerME.message) ...
                );
            end
        end

        % Explicitly restore and verify MATLAB's working directory before reporting 'ok'.
        if ~strcmp(pwd(), origDir)
            cd(origDir);
            if ~strcmp(pwd(), origDir)
                error('matlabls:checkSymbolCollisions:RestorePwdFailed', ...
                    'Failed to restore MATLAB working directory to "%s".', origDir);
            end
        end
        clear cleanupObj;
        result = struct( ...
            'status', 'ok', ...
            'probes', {probes} ...
        );
    catch ME
        result = struct( ...
            'status', 'error', ...
            'errorInfo', char(ME.message) ...
        );
    end
end

function restorePwdSafely (origDir)
    try
        if ~isempty(origDir) && isfolder(origDir)
            cd(origDir);
        end
    catch
        % Ignore restore failure during shutdown
    end
end

function out = normalizeCellStr (raw)
    if isempty(raw)
        out = {};
    elseif ischar(raw)
        out = {raw};
    elseif isstring(raw)
        out = cellstr(raw(:)');
    elseif iscell(raw)
        out = cell(1, numel(raw));
        for idx = 1:numel(raw)
            if isempty(raw{idx})
                out{idx} = '';
            else
                out{idx} = char(string(raw{idx}));
            end
        end
    else
        out = {char(string(raw))};
    end
end

function entries = normalizeWhichOutput (rawWhich)
    if isempty(rawWhich)
        entries = {};
    elseif ischar(rawWhich)
        entries = {rawWhich};
    elseif isstring(rawWhich)
        entries = cellstr(rawWhich(:)');
    elseif iscell(rawWhich)
        entries = {};
        for idx = 1:numel(rawWhich)
            item = rawWhich{idx};
            if ischar(item) || (isstring(item) && isscalar(item))
                s = strtrim(char(item));
                if ~isempty(s)
                    entries{end + 1} = s; %#ok<AGROW>
                end
            end
        end
    else
        entries = {};
    end
end
