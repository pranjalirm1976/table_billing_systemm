import type { Dish, Menu } from '@pos/contracts';
import {
  api,
  Button,
  Field,
  FOOD_LABELS,
  FoodMark,
  Form,
  Notice,
  RadioGroup,
  RequestError,
  Select,
  useAction,
} from '@pos/ui';
import { useRef, useState } from 'react';
import { useBranchId, useRefresh, useStations, useTaxGroups } from './data.ts';
import { TaxSelect, usePricedRows } from './dish-parts.tsx';
import { Loading } from './shell.tsx';

type Props = { menu: Menu; dish?: Dish; categoryId?: string; onSaved: () => void };

/** After adding a dish the form stays open for the next one, in the same category. */
export function DishForm(props: Props) {
  const [round, setRound] = useState({ number: 0, added: '', categoryId: props.categoryId, foodType: '' });
  if (props.dish) return <Fields {...props} />;
  return (
    <div className="grid gap-4">
      {round.added && <Notice>{round.added} is on the menu. Add the next one, or close.</Notice>}
      <Fields
        key={round.number}
        {...props}
        categoryId={round.categoryId}
        foodType={round.foodType}
        onAdded={(added, categoryId, foodType) => setRound({ number: round.number + 1, added, categoryId, foodType })}
      />
    </div>
  );
}

function Fields({
  menu,
  dish,
  categoryId,
  foodType,
  onSaved,
  onAdded,
}: Props & { foodType?: string; onAdded?: (name: string, categoryId: string, foodType: string) => void }) {
  const branchId = useBranchId();
  const refresh = useRefresh('menu');
  const stations = useStations();
  const taxes = useTaxGroups();
  const removal = useAction();
  const sizes = usePricedRows(dish?.variants ?? [], 'sizes');
  const photo = usePhoto(dish);
  if (!stations.data || !taxes.data) return <Loading query={stations.error ? stations : taxes} />;

  return (
    <div className="grid gap-6">
      <Form
        submit={dish ? 'Save' : 'Add dish'}
        onSubmit={async (values) => {
          const body = {
            name: values.name,
            name_hi: values.name_hi,
            description: values.description,
            category_id: values.category_id,
            food_type: values.food_type,
            short_code: values.short_code,
            tax_group_id: 'tax_group_id' in values ? values.tax_group_id || null : (dish?.tax_group_id ?? null),
            image_path: await photo.path(),
            variants: sizes.read(),
            modifier_group_ids: menu.modifier_groups.filter((g) => values[`choice:${g.id}`]).map((g) => g.id),
            ...('station' in values ? { station: { branch_id: branchId, station_id: values.station || null } } : {}),
          };
          if (dish) await api.put(`/menu/items/${dish.id}`, { ...body, version: dish.version });
          else await api.post('/menu/items', body);
          await refresh();
          if (onAdded) onAdded(body.name?.trim() ?? '', body.category_id ?? '', body.food_type ?? '');
          else onSaved();
        }}
      >
        <Field label="Name" name="name" defaultValue={dish?.name} maxLength={120} autoComplete="off" autoFocus />
        <RadioGroup
          label="Kind of food"
          name="food_type"
          defaultValue={dish?.food_type ?? foodType}
          options={(['veg', 'non_veg', 'egg'] as const).map((type) => [
            type,
            <span key={type} className="flex items-center gap-2">
              <FoodMark type={type} />
              <span aria-hidden="true">{FOOD_LABELS[type]}</span>
            </span>,
          ])}
        />
        {sizes.fields}
        <Select label="Category" name="category_id" defaultValue={dish?.category_id ?? categoryId}>
          {menu.categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        {photo.field}
        <Field label="Description" name="description" defaultValue={dish?.description ?? ''} maxLength={600} />
        <div className="grid grid-cols-2 gap-4">
          <Field label="Name in Hindi" name="name_hi" lang="hi" defaultValue={dish?.name_hi ?? ''} maxLength={120} />
          <Field
            label="Code"
            name="short_code"
            defaultValue={dish?.short_code ?? ''}
            maxLength={12}
            autoComplete="off"
            hint="For fast entry at the till"
          />
        </div>
        {menu.modifier_groups.length > 0 && (
          <fieldset>
            <legend className="mb-1 font-medium">Choices</legend>
            {menu.modifier_groups.map((group) => (
              <label key={group.id} className="flex min-h-11 items-center gap-3">
                <input
                  type="checkbox"
                  name={`choice:${group.id}`}
                  defaultChecked={dish?.modifier_group_ids.includes(group.id)}
                  className="size-5 accent-brand"
                />
                <span>
                  {group.name} <span className="text-sm text-quiet">{group.options.map((o) => o.name).join(', ')}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {stations.data.length > 1 && (
          <Select label="Cooked at" name="station" defaultValue={dish?.station_id ?? ''}>
            {stations.data.map((s) => (
              <option key={s.id} value={s.is_default ? '' : s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        )}
        {taxes.data.length > 1 && <TaxSelect value={dish?.tax_group_id ?? null} inherit="Same as the category" />}
      </Form>
      {dish && (
        <div className="grid justify-items-start gap-3 border-t border-line pt-4">
          {removal.error}
          <Button
            look="danger"
            disabled={removal.busy}
            onClick={() =>
              removal.run(async () => {
                await api.delete(`/menu/items/${dish.id}`);
                await refresh();
                onSaved();
              })
            }
          >
            Remove {dish.name} from the menu
          </Button>
        </div>
      )}
    </div>
  );
}

type Uploaded = { image_path: string; image_url: string };

/** Uploads as soon as a picture is chosen, so saving the dish does not have to wait long. */
function usePhoto(dish?: Dish) {
  const [preview, setPreview] = useState(dish?.image_url ?? null);
  const [state, setState] = useState<'idle' | 'uploading' | 'failed'>('idle');
  const [message, setMessage] = useState('');
  const upload = useRef<Promise<string | null>>(Promise.resolve(dish?.image_path ?? null));

  const choose = (file: File) => {
    const kept = upload.current;
    setState('uploading');
    const job = shrink(file)
      .then((small) => api.upload<Uploaded>('/menu/images', small))
      .then((done) => {
        if (upload.current === job) {
          setPreview(done.image_url);
          setState('idle');
        }
        return done.image_path;
      })
      .catch((error) => {
        if (upload.current === job) {
          setState('failed');
          setMessage(error instanceof RequestError ? error.message : 'This picture could not be read.');
        }
        return kept; // the dish keeps the picture it had
      });
    upload.current = job;
  };

  return {
    path: () => upload.current,
    field: (
      <div className="grid gap-2">
        <span className="font-medium">Photo</span>
        <div className="flex flex-wrap items-center gap-4">
          {preview && <img src={preview} alt="The dish" className="h-24 w-32 rounded-base object-cover" />}
          <label className="flex min-h-12 cursor-pointer items-center rounded-base border border-line bg-white px-4 font-semibold focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-brand hover:border-quiet">
            {state === 'uploading' ? 'Uploading' : preview ? 'Choose another photo' : 'Choose photo'}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="sr-only"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) choose(file);
                event.target.value = '';
              }}
            />
          </label>
          {preview && state !== 'uploading' && (
            <Button
              look="link"
              onClick={() => {
                upload.current = Promise.resolve(null);
                setPreview(null);
                setState('idle');
              }}
            >
              Remove photo
            </Button>
          )}
        </div>
        {state === 'failed' && <Notice tone="late">{message}</Notice>}
      </div>
    ),
  };
}

/** A phone photo has 5 MB or more. The menu needs 800 pixels, so most of it never has to travel. */
async function shrink(file: File): Promise<Blob> {
  const picture = await createImageBitmap(file).catch(() => null);
  if (!picture) return file; // the server decides, and says what is wrong
  const scale = Math.min(1, 1600 / Math.max(picture.width, picture.height));
  const canvas = new OffscreenCanvas(Math.round(picture.width * scale), Math.round(picture.height * scale));
  const pen = canvas.getContext('2d');
  if (!pen) return file;
  pen.fillStyle = 'white'; // JPEG has no transparency, which would turn black
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
}
