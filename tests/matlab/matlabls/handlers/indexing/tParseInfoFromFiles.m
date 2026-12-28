% Copyright 2026 The MathWorks, Inc.
classdef tParseInfoFromFiles < matlab.unittest.TestCase
    properties (Access = private)
        TempDir (1, :) char = ''
    end

    methods (TestClassSetup)
        function setup (testCase)
            matlabDir = fullfile(fileparts(mfilename('fullpath')), '..', '..', '..', '..', '..', 'matlab');
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            testCase.TempDir = tempname;
            mkdir(testCase.TempDir);
            testCase.addTeardown(@() rmdir(testCase.TempDir, 's'));
        end
    end

    methods (Test)
        function testPreparedSourcesMatchDiskResults (testCase)
            folder = fullfile(fileparts(mfilename('fullpath')), 'testData');
            paths = [fullfile(folder, "SampleClass.m"), fullfile(folder, "sampleScript.m"), ...
                fullfile(folder, "+package", "sampleFunction.m"), ...
                fullfile(folder, "@FolderClass", "FolderClass.m"), ...
                fullfile(folder, "@FolderClass", "folderFunction.m")];
            disk = matlabls.handlers.indexing.parseInfoFromFiles(paths, 0);
            sources = strings(size(paths));
            for idx = 1:numel(paths)
                testCase.assertEqual(disk{idx}.status, 'ok');
                sources(idx) = disk{idx}.normalizedSource;
            end

            [prepared, handlerMs] = matlabls.handlers.indexing.parseInfoFromFiles(paths, 0, sources);
            testCase.verifyGreaterThanOrEqual(handlerMs, 0);
            for idx = 1:numel(paths)
                testCase.verifyEqual(prepared{idx}.filePath, disk{idx}.filePath);
                testCase.assertEqual(prepared{idx}.status, 'ok');
                testCase.verifyEqual(rmfield(prepared{idx}.codeData, 'timeToIndex'), ...
                    rmfield(disk{idx}.codeData, 'timeToIndex'));
            end
        end

        function testSingleEmptySource (testCase)
            file = fullfile(testCase.TempDir, 'emptySource.m');
            writeBytes(file, uint8('x = 1;'));
            results = matlabls.handlers.indexing.parseInfoFromFiles(file, 0, "");
            testCase.assertEqual(results{1}.status, 'ok');
            testCase.verifyEmpty(results{1}.codeData.globalScope.variableDefinitions);
        end

        function testUnlimitedAndLimitedFiles (testCase)
            file = fullfile(testCase.TempDir, 'limit.m');
            missing = fullfile(testCase.TempDir, 'missing.m');
            writeBytes(file, uint8(sprintf('x = 1;\r\n')));
            expected = sprintf('x = 1;\n');

            for limit = [0, numel(expected)]
                results = matlabls.handlers.indexing.parseInfoFromFiles({file, missing}, limit);
                testCase.verifyEqual(results{1}.status, 'ok');
                testCase.verifyEqual(results{1}.normalizedSource, expected);
                testCase.verifyEqual(results{2}.status, 'error');
                testCase.verifyEqual(results{2}.errorInfo, sprintf('File not found: %s', missing));
            end

            for limit = [1, numel(expected) - 1]
                results = matlabls.handlers.indexing.parseInfoFromFiles({file}, limit);
                testCase.verifyEqual(results{1}.status, 'skippedSizeLimit');
            end
        end

        function testRawByteSha256KnownVectorsAndNormalization (testCase)
            % 1. Empty file -> NIST SHA-256('')
            emptyPath = fullfile(testCase.TempDir, 'empty.m');
            writeBytes(emptyPath, uint8([]));

            % 2. Exact ASCII 'abc' -> NIST SHA-256('abc')
            abcPath = fullfile(testCase.TempDir, 'abc.m');
            writeBytes(abcPath, uint8('abc'));

            % 3. UTF-8 BOM + CRLF file: normalizedSource strips BOM & CR, rawByteSha256 hashes exact disk bytes
            bomPath = fullfile(testCase.TempDir, 'bom_crlf.m');
            bomBytes = [uint8([239 187 191]), uint8(['function x = bom_crlf()', 13, 10, 'x = 1;', 13, 10, 'end', 13, 10])];
            writeBytes(bomPath, bomBytes);

            % 4. Non-ASCII UTF-8 + NUL byte inside comment
            nonAsciiPath = fullfile(testCase.TempDir, 'non_ascii_nul.m');
            nonAsciiBytes = [uint8('% caf'), uint8([195 169 0 10]), uint8('x = 1;'), uint8(10)];
            writeBytes(nonAsciiPath, nonAsciiBytes);

            results = matlabls.handlers.indexing.parseInfoFromFiles( ...
                {emptyPath, abcPath, bomPath, nonAsciiPath}, 1000000);

            testCase.assertEqual(numel(results), 4);
            testCase.assertEqual(results{1}.status, 'ok');
            testCase.assertEqual(results{1}.rawByteSha256, ...
                'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
            testCase.assertEqual(results{1}.normalizedSource, '');

            testCase.assertEqual(results{2}.status, 'ok');
            testCase.assertEqual(results{2}.rawByteSha256, ...
                'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

            testCase.assertEqual(results{3}.status, 'ok');
            testCase.assertEqual(results{3}.rawByteSha256, ...
                '2db468eddb87949db2f49f2d7ab55b62802cbb2aab2408b254579c2efe452ee8');
            testCase.assertFalse(contains(results{3}.normalizedSource, char(13)));
            testCase.assertNotEqual(double(results{3}.normalizedSource(1)), 65279);

            testCase.assertEqual(results{4}.status, 'ok');
            testCase.assertEqual(results{4}.rawByteSha256, computeJavaSha256(nonAsciiBytes));
        end

        function testPureMatlabSha256FallbackMatchesJvmAndNistVectors (testCase)
            % Extract pureMatlabSha256Hex + rotr32 directly from parseInfoFromFiles.m
            % so the -nojvm fallback is verified directly even in a JVM MATLAB session.
            srcPath = fullfile(fileparts(mfilename('fullpath')), '..', '..', '..', '..', '..', ...
                'matlab', '+matlabls', '+handlers', '+indexing', 'parseInfoFromFiles.m');
            srcText = fileread(srcPath);
            idx = strfind(srcText, 'function hexStr = pureMatlabSha256Hex');
            testCase.assertNotEmpty(idx);

            pureDir = fullfile(testCase.TempDir, 'pure_sha');
            mkdir(pureDir);
            purePath = fullfile(pureDir, 'pureMatlabSha256Hex.m');
            fid = fopen(purePath, 'w');
            testCase.assertNotEqual(fid, -1);
            cleanupFid = onCleanup(@() fclose(fid));
            fwrite(fid, srcText(idx(1):end));
            clear cleanupFid;

            addpath(pureDir);
            testCase.addTeardown(@() rmpath(pureDir));
            rehash;

            % Known NIST & SHA-256 padding boundary vectors (0, 3, 55, 56, 63, 64, 65, 128, BOM+CRLF, NUL+UTF-8)
            vectors = {
                uint8([]), ...
                uint8('abc'), ...
                uint8(repmat('a', 1, 55)), ...
                uint8(repmat('a', 1, 56)), ...
                uint8(repmat('a', 1, 63)), ...
                uint8(repmat('a', 1, 64)), ...
                uint8(repmat('a', 1, 65)), ...
                uint8(repmat('b', 1, 128)), ...
                [uint8([239 187 191]), uint8(['function x = bom_crlf()', 13, 10, 'x = 1;', 13, 10, 'end', 13, 10])], ...
                uint8([0, 195, 169, 240, 159, 154, 128, 0, 255])
            };

            testCase.assertEqual(pureMatlabSha256Hex(vectors{1}), ...
                'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
            testCase.assertEqual(pureMatlabSha256Hex(vectors{2}), ...
                'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
            testCase.assertEqual(pureMatlabSha256Hex(vectors{9}), ...
                '2db468eddb87949db2f49f2d7ab55b62802cbb2aab2408b254579c2efe452ee8');

            if usejava('jvm')
                for k = 1:numel(vectors)
                    v = vectors{k};
                    testCase.assertEqual(pureMatlabSha256Hex(v), computeJavaSha256(v), ...
                        sprintf('Mismatch on vector #%d (len=%d)', k, numel(v)));
                end
            end
        end
    end
end

function writeBytes (filePath, bytes)
    fid = fopen(filePath, 'wb');
    assert(fid ~= -1, 'Unable to open file for writing: %s', filePath);
    cleanupObj = onCleanup(@() fclose(fid));
    if ~isempty(bytes)
        fwrite(fid, bytes, 'uint8');
    end
end

function hexStr = computeJavaSha256 (rawBytes)
    md = java.security.MessageDigest.getInstance('SHA-256');
    if ~isempty(rawBytes)
        md.update(rawBytes);
    end
    digestBytes = typecast(md.digest(), 'uint8');
    hexStr = lower(reshape(dec2hex(digestBytes, 2)', 1, []));
end
