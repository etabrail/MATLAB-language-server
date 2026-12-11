function results = parseInfoFromFiles (filePaths, analysisLimit)
    % PARSEINFOFROMFILES Sequentially parses a list of MATLAB files in the MVM process.
    %
    % Runs sequentially in the MVM (never on backgroundPool, because computeCodeData.p
    % invokes matlab.lang.internal.Tokenizer which fails with
    % parallel:threadpool:DisallowedClass on thread-based workers).
    %
    % Each file is decoded from raw UTF-8 bytes via native2unicode (avoiding Windows
    % fileread/fread('*char') non-BMP corruption), stripped of at most one leading UTF-8
    % BOM (U+FEFF), normalized to LF line endings, and pre-checked in UTF-16 code units
    % against analysisLimit before calling computeCodeData.p.
    %
    % Returns a 1xN cell array of structs with fields:
    %   filePath         - char path
    %   status           - 'ok' | 'skippedSizeLimit' | 'error'
    %   codeData         - CodeInfo struct (only when status == 'ok')
    %   normalizedSource - char normalized UTF-16 source text (only when status == 'ok')
    %   errorInfo        - char message (when status == 'error' or 'skippedSizeLimit')

    % Copyright 2026 The MathWorks, Inc.

    if nargin < 2 || isempty(analysisLimit)
        analysisLimit = 0;
    end
    analysisLimit = double(analysisLimit);

    if isempty(filePaths)
        results = cell(1, 0);
        return;
    end

    if ischar(filePaths)
        filePathStrings = string({filePaths});
    else
        filePathStrings = string(filePaths);
        filePathStrings = filePathStrings(:)';
    end

    numFiles = numel(filePathStrings);
    results = cell(1, numFiles);

    for idx = 1:numFiles
        filePath = char(filePathStrings(idx));
        results{idx} = parseSingleFile(filePath, analysisLimit);
    end
end

function entry = parseSingleFile (filePath, analysisLimit)
    try
        if ~isfile(filePath)
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'error', ...
                'errorInfo', sprintf('File not found: %s', filePath) ...
            );
            return;
        end

        info = dir(filePath);
        if isempty(info) || info(1).isdir
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'error', ...
                'errorInfo', sprintf('File not found: %s', filePath) ...
            );
            return;
        end

        diskBytes = double(info(1).bytes);

        % Fast-path upper-bound rejection for very large files:
        % Every UTF-16 code unit encodes to at most 4 UTF-8 bytes (+3 for an optional BOM).
        if analysisLimit > 0 && diskBytes > (4 * analysisLimit + 3)
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'skippedSizeLimit', ...
                'errorInfo', sprintf('File exceeds maxFileSizeForAnalysis (%d UTF-16 code units).', analysisLimit) ...
            );
            return;
        end

        code = readNormalizedUtf8File(filePath);

        % Fast-path note: diskBytes <= analysisLimit guarantees numel(code) <= analysisLimit.
        % Whenever diskBytes > analysisLimit, enforce exact UTF-16 code unit limit after
        % BOM stripping and CRLF/CR -> LF normalization, BEFORE calling computeCodeData.p.
        if analysisLimit > 0 && diskBytes > analysisLimit && numel(code) > analysisLimit
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'skippedSizeLimit', ...
                'errorInfo', sprintf('File exceeds maxFileSizeForAnalysis (%d UTF-16 code units).', analysisLimit) ...
            );
            return;
        end

        codeData = matlabls.handlers.indexing.parseInfoFromDocument(code, filePath, analysisLimit);

        if isstruct(codeData) && isfield(codeData, 'errorInfo') && ~isempty(codeData.errorInfo)
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'error', ...
                'errorInfo', char(string(codeData.errorInfo)) ...
            );
            return;
        end

        entry = struct( ...
            'filePath', filePath, ...
            'status', 'ok', ...
            'codeData', codeData, ...
            'normalizedSource', code ...
        );
    catch ME
        entry = struct( ...
            'filePath', filePath, ...
            'status', 'error', ...
            'errorInfo', char(ME.message) ...
        );
    end
end

function code = readNormalizedUtf8File (filePath)
    fid = fopen(filePath, 'rb');
    if fid == -1
        error('matlabls:indexing:FileOpenFailed', 'Unable to open file: %s', filePath);
    end
    cleanupObj = onCleanup(@() fclose(fid));

    rawBytes = fread(fid, '*uint8');
    clear cleanupObj;

    if isempty(rawBytes)
        code = '';
        return;
    end

    code = native2unicode(rawBytes', 'UTF-8');

    % Strip at most one leading UTF-8 BOM (U+FEFF)
    if ~isempty(code) && uint16(code(1)) == uint16(65279)
        code = code(2:end);
    end

    % Normalize CRLF and bare CR to LF before UTF-16 length checks and AST generation
    code = strrep(code, sprintf('\r\n'), newline);
    code = strrep(code, sprintf('\r'), newline);
end
