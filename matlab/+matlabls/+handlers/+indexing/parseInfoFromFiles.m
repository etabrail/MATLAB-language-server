function [results, handlerMs, grouped] = parseInfoFromFiles (filePaths, analysisLimit, sources)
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
    % With a third argument, the caller supplies normalized source strings in
    % file order and keeps the corresponding source revisions. The second output
    % measures handler time in milliseconds, excluding MVM scheduling and transfer.
    %
    % Returns a 1xN cell array of structs with fields:
    %   filePath         - char path
    %   status           - 'ok' | 'skippedSizeLimit' | 'error'
    %   codeData         - CodeInfo struct (only when status == 'ok')
    %   normalizedSource - char normalized UTF-16 source text (disk reads only)
    %   rawByteSha256    - char lowercase hex SHA-256 of raw disk bytes (disk reads only)
    %   errorInfo        - char message (when status == 'error' or 'skippedSizeLimit')

    % Copyright 2026 The MathWorks, Inc.

    % The third output counts files parsed in groups.
    started = tic;
    grouped = 0;
    if nargin < 2 || isempty(analysisLimit)
        analysisLimit = 0;
    end
    analysisLimit = double(analysisLimit);

    if isempty(filePaths)
        results = cell(1, 0);
        handlerMs = 1000 * toc(started);
        return;
    end

    if ischar(filePaths)
        filePathStrings = string({filePaths});
    else
        filePathStrings = string(filePaths);
        filePathStrings = filePathStrings(:)';
    end

    numFiles = numel(filePathStrings);
    if nargin == 3 && analysisLimit == 0 && numFiles > 1
        results = matlabls.handlers.indexing.parseFunctionGroups(filePathStrings, sources);
        grouped = nnz(~cellfun(@isempty, results));
    else
        results = cell(1, numFiles);
    end

    for idx = find(cellfun(@isempty, results))
        filePath = char(filePathStrings(idx));
        try
            if nargin == 3
                results{idx} = parseSource(filePath, char(sources(idx)), analysisLimit);
            else
                results{idx} = parseSingleFile(filePath, analysisLimit);
            end
        catch ME
            results{idx} = struct('filePath', filePath, 'status', 'error', 'errorInfo', char(ME.message));
        end
    end
    handlerMs = 1000 * toc(started);
end

function entry = parseSingleFile (filePath, analysisLimit)
    if ~isfile(filePath)
        entry = struct( ...
            'filePath', filePath, ...
            'status', 'error', ...
            'errorInfo', sprintf('File not found: %s', filePath) ...
        );
        return;
    end

    if analysisLimit > 0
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
        if diskBytes > (4 * analysisLimit + 3)
            entry = struct( ...
                'filePath', filePath, ...
                'status', 'skippedSizeLimit', ...
                'errorInfo', sprintf('File exceeds maxFileSizeForAnalysis (%d UTF-16 code units).', analysisLimit) ...
            );
            return;
        end
    end

    [code, rawByteSha256] = readNormalizedUtf8File(filePath);

    entry = parseSource(filePath, code, analysisLimit);
    if strcmp(entry.status, 'ok')
        entry.normalizedSource = code;
        entry.rawByteSha256 = rawByteSha256;
    end
end

function entry = parseSource (filePath, code, analysisLimit)
    % Enforce the exact limit after source normalization.
    if analysisLimit > 0 && numel(code) > analysisLimit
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

    entry = struct('filePath', filePath, 'status', 'ok', 'codeData', codeData);
end

function [code, rawByteSha256] = readNormalizedUtf8File (filePath)
    fid = fopen(filePath, 'rb');
    if fid == -1
        error('matlabls:indexing:FileOpenFailed', 'Unable to open file: %s', filePath);
    end
    cleanupObj = onCleanup(@() fclose(fid));

    rawBytes = fread(fid, '*uint8');
    clear cleanupObj;

    rawByteSha256 = computeSha256Hex(rawBytes);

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

function hexStr = computeSha256Hex (rawBytes)
    if usejava('jvm')
        md = java.security.MessageDigest.getInstance('SHA-256');
        if ~isempty(rawBytes)
            md.update(rawBytes);
        end
        digestBytes = typecast(md.digest(), 'uint8');
        hexStr = lower(reshape(dec2hex(digestBytes, 2)', 1, []));
        return;
    end
    hexStr = pureMatlabSha256Hex(rawBytes);
end

function hexStr = pureMatlabSha256Hex (rawBytes)
    % FIPS 180-4 SHA-256 fallback for -nojvm MATLAB sessions.
    bytes = uint8(rawBytes(:)');
    bitLen = uint64(numel(bytes)) * uint64(8);
    padZeroLen = mod(55 - mod(numel(bytes), 64), 64);
    lenBytes = typecast(swapbytes(bitLen), 'uint8');
    msg = [bytes, uint8(128), zeros(1, padZeroLen, 'uint8'), lenBytes];

    K = uint32([ ...
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, ...
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, ...
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, ...
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, ...
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, ...
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, ...
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, ...
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

    H = uint32([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, ...
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    m32 = uint64(4294967296);

    numBlocks = numel(msg) / 64;
    for b = 1:numBlocks
        blk = msg((b - 1) * 64 + 1 : b * 64);
        W = zeros(1, 64, 'uint32');
        W(1:16) = swapbytes(typecast(blk, 'uint32'));
        for t = 17:64
            w15 = W(t - 15);
            s0 = bitxor(bitxor(rotr32(w15, 7), rotr32(w15, 18)), bitshift(w15, -3));
            w2 = W(t - 2);
            s1 = bitxor(bitxor(rotr32(w2, 17), rotr32(w2, 19)), bitshift(w2, -10));
            W(t) = uint32(mod(uint64(W(t - 16)) + uint64(s0) + uint64(W(t - 7)) + uint64(s1), m32));
        end

        a = H(1); b0 = H(2); c = H(3); d = H(4);
        e = H(5); f = H(6); g = H(7); h = H(8);

        for t = 1:64
            S1 = bitxor(bitxor(rotr32(e, 6), rotr32(e, 11)), rotr32(e, 25));
            ch = bitxor(bitand(e, f), bitand(bitcmp(e), g));
            temp1 = uint32(mod(uint64(h) + uint64(S1) + uint64(ch) + uint64(K(t)) + uint64(W(t)), m32));
            S0 = bitxor(bitxor(rotr32(a, 2), rotr32(a, 13)), rotr32(a, 22));
            maj = bitxor(bitxor(bitand(a, b0), bitand(a, c)), bitand(b0, c));
            temp2 = uint32(mod(uint64(S0) + uint64(maj), m32));

            h = g; g = f; f = e;
            e = uint32(mod(uint64(d) + uint64(temp1), m32));
            d = c; c = b0; b0 = a;
            a = uint32(mod(uint64(temp1) + uint64(temp2), m32));
        end

        H(1) = uint32(mod(uint64(H(1)) + uint64(a), m32));
        H(2) = uint32(mod(uint64(H(2)) + uint64(b0), m32));
        H(3) = uint32(mod(uint64(H(3)) + uint64(c), m32));
        H(4) = uint32(mod(uint64(H(4)) + uint64(d), m32));
        H(5) = uint32(mod(uint64(H(5)) + uint64(e), m32));
        H(6) = uint32(mod(uint64(H(6)) + uint64(f), m32));
        H(7) = uint32(mod(uint64(H(7)) + uint64(g), m32));
        H(8) = uint32(mod(uint64(H(8)) + uint64(h), m32));
    end

    outBytes = typecast(swapbytes(H), 'uint8');
    hexStr = lower(reshape(dec2hex(outBytes, 2)', 1, []));
end

function y = rotr32 (x, n)
    y = bitor(bitshift(x, -n), bitshift(x, 32 - n));
end
