import { useState } from 'react';
import { Alert, AlertTitle, Box, Button } from '@mui/material';
import type { ResearchBanner } from '../useResearchSession';

/** Shows a research session's title, findings summary, and anything that could not be applied. */
export default function ResearchSessionBanner({
  banner,
  onClose,
}: {
  banner: ResearchBanner;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const hasDetails = !!banner.summary || banner.warnings.length > 0;
  return (
    <Alert
      severity={banner.error ? 'error' : banner.warnings.length ? 'warning' : 'info'}
      onClose={onClose}
      action={
        hasDetails && !banner.error ? (
          <Button color="inherit" size="small" onClick={() => setExpanded((value) => !value)}>
            {expanded ? 'Hide' : 'Show'}
          </Button>
        ) : undefined
      }
      sx={{ borderRadius: 0, py: 0.25, '& .MuiAlert-message': { width: '100%' } }}
      role="region"
      aria-label="AI research session"
    >
      <AlertTitle sx={{ mb: expanded && hasDetails ? 0.5 : 0, fontSize: 14 }}>
        {banner.error ? banner.title : `AI research: ${banner.title || 'Untitled session'}`}
      </AlertTitle>
      {banner.error && <Box sx={{ fontSize: 13 }}>{banner.error}</Box>}
      {expanded && !banner.error && (
        <>
          {/* Plain text: session content is untrusted and is never rendered as HTML. */}
          {banner.summary && (
            <Box
              sx={{
                whiteSpace: 'pre-wrap',
                fontSize: 13,
                maxHeight: 160,
                overflowY: 'auto',
              }}
            >
              {banner.summary}
            </Box>
          )}
          {banner.warnings.length > 0 && (
            <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5, fontSize: 12 }}>
              {banner.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </Box>
          )}
        </>
      )}
    </Alert>
  );
}
