function sendLocalReply(replyId, value)
    % Send the completed result before MATLAB delivers its regular response.
    % Copyright 2026 The MathWorks, Inc.
    try
        bytes = unicode2native(jsonencode(value), 'UTF-8');
        pipe = java.io.RandomAccessFile(['\\.\pipe\matlabls-index-' replyId], 'rw');
        cleanup = onCleanup(@() pipe.close()); %#ok<NASGU>
        pipe.write(typecast(bytes, 'int8'));
    catch
        % The caller can still use the regular response.
    end
end
