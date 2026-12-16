import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  BACKOFFICE_RETURN_TO_PREFIX,
  resolveBackofficeReturnTo,
} from '@open-mercato/shared/lib/navigation/returnTo'
import CustomersConfigurationSections from '../../../components/CustomersConfigurationSections'

export default async function CustomersConfigurationPage({
  searchParams,
}: {
  searchParams?: { returnTo?: string | string[] }
}) {
  const { translate } = await resolveTranslations()
  const rawReturnTo = typeof searchParams?.returnTo === 'string' && searchParams.returnTo.trim().length
    ? searchParams.returnTo
    : null
  const returnTo = rawReturnTo ? resolveBackofficeReturnTo(rawReturnTo, BACKOFFICE_RETURN_TO_PREFIX) : null

  return (
    <Page>
      <PageBody>
        <div className="space-y-8">
          {returnTo ? (
            <Button asChild variant="outline" size="sm">
              <Link href={returnTo}>
                {translate('common.back', 'Back')}
              </Link>
            </Button>
          ) : null}
          <CustomersConfigurationSections />
        </div>
      </PageBody>
    </Page>
  )
}
